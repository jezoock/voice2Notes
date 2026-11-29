package com.jezoock.voice2notes.voice

import android.accessibilityservice.AccessibilityService
import android.content.Intent
import android.view.KeyEvent
import android.view.accessibility.AccessibilityEvent

/**
 * Service d'accessibilité strictement opt-in détectant un appui simultané
 * Volume + et Volume - pour déclencher le mode dictaphone sans regarder l'écran.
 */
class VolumeShortcutAccessibilityService : AccessibilityService() {

    private var volUpDown = false
    private var volDownDown = false
    private var lastTriggerMs = 0L

    override fun onAccessibilityEvent(event: AccessibilityEvent?) = Unit

    override fun onInterrupt() = Unit

    override fun onKeyEvent(event: KeyEvent): Boolean {
        if (event.keyCode != KeyEvent.KEYCODE_VOLUME_UP && event.keyCode != KeyEvent.KEYCODE_VOLUME_DOWN) {
            return false
        }

        val isDown = event.action == KeyEvent.ACTION_DOWN
        if (event.keyCode == KeyEvent.KEYCODE_VOLUME_UP) {
            volUpDown = isDown
        } else if (event.keyCode == KeyEvent.KEYCODE_VOLUME_DOWN) {
            volDownDown = isDown
        }

        if (volUpDown && volDownDown) {
            val now = System.currentTimeMillis()
            if (now - lastTriggerMs > 1_200L) {
                lastTriggerMs = now
                val toggle = Intent(this, VoiceShortcutActivity::class.java).apply {
                    action = "com.jezoock.voice2notes.ACTION_TOGGLE_RECORDING"
                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                }
                startActivity(toggle)
            }
            return true
        }
        return false
    }
}
