package expo.modules.t3nativecontrols

import android.content.Context
import android.os.Build
import android.view.KeyEvent
import android.view.View
import android.view.ViewTreeObserver
import android.view.Window
import android.view.inputmethod.BaseInputConnection
import android.widget.TextView
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.viewevent.EventDispatcher
import expo.modules.kotlin.views.ExpoView

class T3KeyboardCommandsModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("T3KeyboardCommands")

    View(T3KeyboardCommandsView::class) {
      Prop("enabledCommands") { view: T3KeyboardCommandsView, commands: List<String> ->
        view.enabledCommands = commands.toSet()
      }
      Events("onCommand")
    }
  }
}

class T3KeyboardCommandsView(
  context: Context,
  appContext: AppContext
) : ExpoView(context, appContext) {
  private val onCommand by EventDispatcher()
  private val reclaimFocus = Runnable {
    if (!hasWindowFocus() || !isShown || enabledCommands.isEmpty()) return@Runnable
    // A touch-opened palette has no search focus, and Android dispatches keys down the focus path.
    val root = rootView
    val focused = root.findFocus()
    if (focused == null || focused === root) requestFocus()
  }
  private val focusListener = ViewTreeObserver.OnGlobalFocusChangeListener { _, focused ->
    if (focused == null || focused === rootView) post(reclaimFocus)
  }

  var enabledCommands = emptySet<String>()
    set(commands) {
      field = commands
      if (isAttachedToWindow) post(reclaimFocus)
    }

  private val jumpModifier = JumpModifierTracker { held ->
    if (held && !enabledCommands.contains("thread.jump.1")) return@JumpModifierTracker false
    onCommand(mapOf("command" to if (held) "threadJumpHold" else "threadJumpRelease"))
    true
  }

  private var keyCapture: KeyCaptureCallback? = null

  init {
    isFocusableInTouchMode = true
    descendantFocusability = FOCUS_AFTER_DESCENDANTS
    importantForAccessibility = IMPORTANT_FOR_ACCESSIBILITY_NO
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) defaultFocusHighlightEnabled = false
  }

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    viewTreeObserver.addOnGlobalFocusChangeListener(focusListener)
    post(reclaimFocus)
    installKeyCapture()
  }

  override fun onDetachedFromWindow() {
    keyCapture?.let { capture ->
      capture.detach()
      val window = appContext.currentActivity?.window
      if (window?.callback === capture) window.callback = capture.base
    }
    keyCapture = null
    viewTreeObserver.removeOnGlobalFocusChangeListener(focusListener)
    removeCallbacks(reclaimFocus)
    super.onDetachedFromWindow()
  }

  // The activity can still be unknown at attach, and other code may swap the window callback, so
  // this runs again whenever the window gains focus.
  private fun installKeyCapture() {
    val window = appContext.currentActivity?.window
    val current = window?.callback
    if (window == null || current == null || current === keyCapture) return
    keyCapture?.detach()
    keyCapture = KeyCaptureCallback(current, ::handleKeyEvent).also { window.callback = it }
  }

  private fun handleKeyEvent(event: KeyEvent): Boolean {
    jumpModifier.onKeyEvent(event)
    val command = commandForEvent(event) ?: return false
    onCommand(mapOf("command" to command))
    return true
  }

  override fun onWindowFocusChanged(hasWindowFocus: Boolean) {
    super.onWindowFocusChanged(hasWindowFocus)
    if (hasWindowFocus) {
      post(reclaimFocus)
      installKeyCapture()
    } else {
      // A release while another window has focus never arrives.
      jumpModifier.release()
    }
  }

  override fun dispatchKeyEvent(event: KeyEvent): Boolean {
    val command = commandForEvent(event) ?: return super.dispatchKeyEvent(event)
    // Let terminal input handle Ctrl+K before the app-level shortcut.
    val handledByChild = command == "commandPalette" && "paletteDismiss" !in enabledCommands &&
      super.dispatchKeyEvent(event)
    val canRepeat = command == "paletteNext" || command == "palettePrevious"
    if (!handledByChild && (event.repeatCount == 0 || canRepeat)) {
      onCommand(mapOf("command" to command))
    }
    return true
  }

  private fun commandForEvent(event: KeyEvent): String? {
    if (event.action != KeyEvent.ACTION_DOWN || event.flags and KeyEvent.FLAG_SOFT_KEYBOARD != 0) {
      return null
    }
    return keyboardCommandFor(
      event.keyCode,
      event.modifiers,
      enabledCommands,
      findFocus()
    )?.takeUnless {
      ("paletteDismiss" in enabledCommands || it == "commandPalette") && hasComposingText()
    }
  }

  private fun hasComposingText(): Boolean {
    val text = (findFocus() as? TextView)?.editableText ?: return false
    return BaseInputConnection.getComposingSpanStart(text) >= 0
  }
}

private const val CTRL_SHIFT = KeyEvent.META_CTRL_ON or KeyEvent.META_SHIFT_ON
private const val COMMAND_MODIFIERS = CTRL_SHIFT or KeyEvent.META_ALT_ON or KeyEvent.META_META_ON or
  KeyEvent.META_SYM_ON or KeyEvent.META_FUNCTION_ON
private val PALETTE_NAVIGATION_COMMANDS = mapOf(
  KeyEvent.KEYCODE_DPAD_UP to "palettePrevious",
  KeyEvent.KEYCODE_DPAD_DOWN to "paletteNext",
  KeyEvent.KEYCODE_ENTER to "paletteConfirm",
  KeyEvent.KEYCODE_NUMPAD_ENTER to "paletteConfirm"
)

internal fun keyboardCommandFor(
  keyCode: Int,
  modifiers: Int,
  enabledCommands: Set<String>,
  focusedView: View? = null
): String? {
  val command = when (modifiers and COMMAND_MODIFIERS) {
    KeyEvent.META_CTRL_ON -> when (keyCode) {
      KeyEvent.KEYCODE_K -> "commandPalette"
      in KeyEvent.KEYCODE_1..KeyEvent.KEYCODE_9 -> "thread.jump.${keyCode - KeyEvent.KEYCODE_1 + 1}"
      else -> null
    }
    CTRL_SHIFT -> when (keyCode) {
      KeyEvent.KEYCODE_C -> "copyThreadReference"
      KeyEvent.KEYCODE_H -> "cycleHost"
      else -> null
    }
    0 -> {
      // Keep focus traversal and activation together when Android is focused on an action.
      if (focusedView?.isClickable == true && !focusedView.onCheckIsTextEditor()) return null
      PALETTE_NAVIGATION_COMMANDS[keyCode]
    }
    else -> null
  }
  return command?.takeIf { it in enabledCommands }
}

/**
 * Tracks Ctrl held on its own, for the thread jump hints. [report] returns whether it reported a
 * hold, so a release is only reported after one.
 */
class JumpModifierTracker(private val report: (held: Boolean) -> Boolean) {
  private var reported = false

  fun onKeyEvent(event: KeyEvent) {
    val down = event.action == KeyEvent.ACTION_DOWN
    val ctrlKey = isCtrlKey(event.keyCode)
    val ctrlAlone = isCtrlAlone(event, ctrlKey)
    when {
      down && ctrlKey && ctrlAlone -> {
        if (!reported) reported = report(true)
      }
      // A digit keeps the hints for the next jump; any other key makes this another shortcut.
      down && ctrlAlone && event.keyCode in KeyEvent.KEYCODE_1..KeyEvent.KEYCODE_9 -> {}
      down || ctrlKey -> release()
    }
  }

  private fun isCtrlKey(keyCode: Int) =
    keyCode == KeyEvent.KEYCODE_CTRL_LEFT || keyCode == KeyEvent.KEYCODE_CTRL_RIGHT

  // The Ctrl key's own press may not carry the Ctrl meta state yet.
  private fun isCtrlAlone(event: KeyEvent, ctrlKey: Boolean) =
    (event.isCtrlPressed || ctrlKey) &&
      !event.isShiftPressed &&
      !event.isAltPressed &&
      !event.isMetaPressed

  fun release() {
    if (!reported) return
    reported = false
    report(false)
  }
}

/** Hands each key to [onKey] first, then to the window callback it wraps. */
class KeyCaptureCallback(
  val base: Window.Callback,
  onKey: (KeyEvent) -> Boolean
) : Window.Callback by base {
  private var onKey: ((KeyEvent) -> Boolean)? = onKey

  // Another callback may have wrapped this one, so a detached view stops capturing in place.
  fun detach() {
    onKey = null
  }

  override fun dispatchKeyEvent(event: KeyEvent): Boolean =
    onKey?.invoke(event) == true || base.dispatchKeyEvent(event)
}
