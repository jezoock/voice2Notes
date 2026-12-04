package com.jezoock.voice2notes.voice

import androidx.core.content.FileProvider

/**
 * Sous-classe dédiée de [FileProvider] afin d'éviter tout conflit de fusion de
 * manifeste Android avec le `FileProvider` généré par Tauri.
 */
class VoiceUpdateFileProvider : FileProvider()
