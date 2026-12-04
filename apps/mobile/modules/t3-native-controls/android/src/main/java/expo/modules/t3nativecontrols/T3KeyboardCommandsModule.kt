package expo.modules.t3nativecontrols

import android.content.Context
import android.os.Build
import android.view.KeyEvent
import android.view.View
import android.view.ViewTreeObserver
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
  }

  override fun onDetachedFromWindow() {
    viewTreeObserver.removeOnGlobalFocusChangeListener(focusListener)
    removeCallbacks(reclaimFocus)
    super.onDetachedFromWindow()
  }

  override fun onWindowFocusChanged(hasWindowFocus: Boolean) {
    super.onWindowFocusChanged(hasWindowFocus)
    if (hasWindowFocus) post(reclaimFocus)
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
    KeyEvent.META_CTRL_ON -> if (keyCode == KeyEvent.KEYCODE_K) "commandPalette" else null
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
