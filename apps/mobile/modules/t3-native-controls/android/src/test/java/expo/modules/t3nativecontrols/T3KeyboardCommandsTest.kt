package expo.modules.t3nativecontrols

import android.view.KeyEvent
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class T3KeyboardCommandsTest {
  private val appCommands = setOf("commandPalette", "copyThreadReference", "cycleHost")
  private val paletteCommands = setOf(
    "commandPalette",
    "paletteNext",
    "palettePrevious",
    "paletteConfirm",
    "paletteDismiss"
  )

  @Test
  fun togglesThePaletteWithCtrlKInEitherScope() {
    for (commands in listOf(appCommands, paletteCommands)) {
      for (ctrl in listOf(KeyEvent.META_CTRL_LEFT_ON, KeyEvent.META_CTRL_RIGHT_ON)) {
        assertEquals(
          "commandPalette",
          keyboardCommandFor(
            KeyEvent.KEYCODE_K,
            KeyEvent.META_CTRL_ON or ctrl,
            commands
          )
        )
      }
      assertNull(keyboardCommandFor(KeyEvent.KEYCODE_K, 0, commands))
      assertNull(keyboardCommandFor(KeyEvent.KEYCODE_K, KeyEvent.META_META_ON, commands))
      assertNull(
        keyboardCommandFor(
          KeyEvent.KEYCODE_K,
          KeyEvent.META_CTRL_ON or KeyEvent.META_ALT_ON,
          commands
        )
      )
      assertNull(
        keyboardCommandFor(
          KeyEvent.KEYCODE_K,
          KeyEvent.META_CTRL_ON or KeyEvent.META_SHIFT_ON,
          commands
        )
      )
    }
    assertNull(keyboardCommandFor(KeyEvent.KEYCODE_K, KeyEvent.META_CTRL_ON, emptySet()))
  }

  @Test
  fun navigatesAndConfirmsOnlyWithUnmodifiedKeysInThePalette() {
    val keys = mapOf(
      KeyEvent.KEYCODE_DPAD_DOWN to "paletteNext",
      KeyEvent.KEYCODE_DPAD_UP to "palettePrevious",
      KeyEvent.KEYCODE_ENTER to "paletteConfirm",
      KeyEvent.KEYCODE_NUMPAD_ENTER to "paletteConfirm",
    )
    for ((key, command) in keys) {
      assertEquals(command, keyboardCommandFor(key, 0, paletteCommands))
      assertNull(keyboardCommandFor(key, 0, appCommands))
      assertNull(keyboardCommandFor(key, KeyEvent.META_SHIFT_ON, paletteCommands))
      assertNull(keyboardCommandFor(key, KeyEvent.META_CTRL_ON, paletteCommands))
    }
    val platformKeys = listOf(
      KeyEvent.KEYCODE_DPAD_LEFT,
      KeyEvent.KEYCODE_DPAD_RIGHT,
      KeyEvent.KEYCODE_BACK,
      KeyEvent.KEYCODE_ESCAPE
    )
    for (key in platformKeys) {
      assertNull(keyboardCommandFor(key, 0, paletteCommands))
    }
  }

  @Test
  fun preservesExistingCtrlShiftShortcuts() {
    val ctrlShift = KeyEvent.META_CTRL_ON or KeyEvent.META_SHIFT_ON
    assertEquals(
      "copyThreadReference",
      keyboardCommandFor(KeyEvent.KEYCODE_C, ctrlShift, appCommands)
    )
    assertEquals("cycleHost", keyboardCommandFor(KeyEvent.KEYCODE_H, ctrlShift, appCommands))
    assertNull(keyboardCommandFor(KeyEvent.KEYCODE_C, KeyEvent.META_CTRL_ON, appCommands))
    assertNull(keyboardCommandFor(KeyEvent.KEYCODE_H, ctrlShift, paletteCommands))
  }
}
