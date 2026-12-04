package expo.modules.t3nativecontrols

import android.app.Activity
import android.os.Looper
import android.view.KeyEvent
import android.view.View
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [36], manifest = Config.NONE)
class T3KeyboardCommandsFocusTest {
  private val commands = setOf(
    "commandPalette",
    "paletteNext",
    "palettePrevious",
    "paletteConfirm",
    "paletteDismiss"
  )

  @Test
  fun enterActivatesTheSecondResultWhenItHasKeyboardFocus() {
    val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
    val activated = mutableListOf<Int>()
    val results = (1..2).map { result ->
      Button(activity).apply {
        isFocusableInTouchMode = true
        setOnClickListener { activated.add(result) }
      }
    }
    val palette = LinearLayout(activity).apply {
      orientation = LinearLayout.VERTICAL
      results.forEach { addView(it) }
    }
    activity.setContentView(palette)
    palette.measure(
      View.MeasureSpec.makeMeasureSpec(320, View.MeasureSpec.EXACTLY),
      View.MeasureSpec.makeMeasureSpec(480, View.MeasureSpec.EXACTLY)
    )
    palette.layout(0, 0, 320, 480)
    assertTrue(results[0].requestFocus())
    assertTrue(results[0].focusSearch(View.FOCUS_FORWARD)?.requestFocus() == true)
    assertEquals(results[1], palette.findFocus())

    for (key in listOf(KeyEvent.KEYCODE_ENTER, KeyEvent.KEYCODE_NUMPAD_ENTER)) {
      assertNull(keyboardCommandFor(key, 0, commands, palette.findFocus()))
      assertTrue(palette.dispatchKeyEvent(KeyEvent(KeyEvent.ACTION_DOWN, key)))
      assertTrue(palette.dispatchKeyEvent(KeyEvent(KeyEvent.ACTION_UP, key)))
    }
    shadowOf(Looper.getMainLooper()).idle()
    assertEquals(listOf(2, 2), activated)
    for (key in listOf(KeyEvent.KEYCODE_DPAD_UP, KeyEvent.KEYCODE_DPAD_DOWN)) {
      assertNull(keyboardCommandFor(key, 0, commands, palette.findFocus()))
    }
  }

  @Test
  fun keepsPaletteCommandsWhenSearchHasFocus() {
    val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
    val search = EditText(activity)
    assertEquals("paletteConfirm", keyboardCommandFor(KeyEvent.KEYCODE_ENTER, 0, commands, search))
    assertEquals("paletteNext", keyboardCommandFor(KeyEvent.KEYCODE_DPAD_DOWN, 0, commands, search))
  }
}
