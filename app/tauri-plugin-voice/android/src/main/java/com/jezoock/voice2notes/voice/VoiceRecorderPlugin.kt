package com.jezoock.voice2notes.voice

import android.Manifest
import android.app.Activity
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import app.tauri.PermissionState
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.Permission
import app.tauri.annotation.PermissionCallback
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import java.io.File

@InvokeArg
class StartListeningArgs {
    var language: String = "fr"
    var wakeWord: String = "Application"
    var recordAudioBackup: Boolean = true
    var enableLiveStt: Boolean = false
}

@InvokeArg
class HapticArgs {
    var cue: String = "short_single"
}

@InvokeArg
class OpenShortcutSettingsArgs {
    var target: String = "assistant"
}

@InvokeArg
class SpeakTextArgs {
    var text: String = ""
    var language: String = "fr"
}

@InvokeArg
class InstallApkArgs {
    var apkPath: String = ""
}

@TauriPlugin(
    permissions = [
        Permission(strings = [Manifest.permission.RECORD_AUDIO], alias = "microphone")
    ]
)
class VoiceRecorderPlugin(private val activity: Activity) : Plugin(activity), VoiceEventListener {

    private var pendingStartArgs: StartListeningArgs? = null
    private var ttsEngine: android.speech.tts.TextToSpeech? = null

    override fun load(webView: android.webkit.WebView) {
        super.load(webView)
        VoiceEventBus.register(this)
    }

    @Command
    fun startListening(invoke: Invoke) {
        val args = invoke.parseArgs(StartListeningArgs::class.java)
        if (getPermissionState("microphone") != PermissionState.GRANTED) {
            pendingStartArgs = args
            requestPermissionForAlias("microphone", invoke, "onMicrophonePermissionResult")
            return
        }
        beginRecording(args, invoke)
    }

    @PermissionCallback
    private fun onMicrophonePermissionResult(invoke: Invoke) {
        val args = pendingStartArgs ?: StartListeningArgs()
        pendingStartArgs = null
        if (getPermissionState("microphone") == PermissionState.GRANTED) {
            beginRecording(args, invoke)
        } else {
            invoke.reject("Permission microphone refusée par l'utilisateur")
        }
    }

    private fun beginRecording(args: StartListeningArgs, invoke: Invoke) {
        VoiceForegroundService.start(
            activity,
            args.language,
            args.recordAudioBackup,
            args.enableLiveStt
        )
        invoke.resolve(buildStatusObject(listening = true))
    }

    @Command
    fun stopListening(invoke: Invoke) {
        val durationMs = if (VoiceEventBus.startedAtMs > 0L) {
            (System.currentTimeMillis() - VoiceEventBus.startedAtMs).coerceAtLeast(0L)
        } else {
            0L
        }
        val audioPath = VoiceForegroundService.stopAndFinalize(activity)
        val ret = JSObject().apply {
            if (audioPath != null) {
                put("audioFilePath", audioPath)
            }
            put("durationMs", durationMs)
        }
        invoke.resolve(ret)
    }

    @Command
    fun triggerHaptic(invoke: Invoke) {
        val args = invoke.parseArgs(HapticArgs::class.java)
        VoiceEventBus.playHaptic(activity, args.cue)
        invoke.resolve(JSObject().apply { put("ok", true) })
    }

    @Command
    fun getRecorderStatus(invoke: Invoke) {
        invoke.resolve(buildStatusObject(listening = VoiceEventBus.isListening))
    }

    @Command
    fun openShortcutSettings(invoke: Invoke) {
        val args = invoke.parseArgs(OpenShortcutSettingsArgs::class.java)
        val intent = when (args.target) {
            "app_details" -> Intent(
                Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                Uri.fromParts("package", activity.packageName, null)
            )
            else -> Intent(Settings.ACTION_VOICE_INPUT_SETTINGS)
        }.apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        try {
            activity.startActivity(intent)
            invoke.resolve(JSObject().apply { put("ok", true) })
        } catch (err: Throwable) {
            invoke.reject("Impossible d'ouvrir les paramètres Android : ${err.message}")
        }
    }

    @Command
    fun speakText(invoke: Invoke) {
        val args = invoke.parseArgs(SpeakTextArgs::class.java)
        val text = args.text.trim()
        if (text.isEmpty()) {
            invoke.resolve(JSObject().apply { put("ok", false) })
            return
        }
        val locale = if (args.language.lowercase().startsWith("en")) {
            java.util.Locale.ENGLISH
        } else {
            java.util.Locale.FRENCH
        }
        ttsEngine?.shutdown()
        ttsEngine = android.speech.tts.TextToSpeech(activity.applicationContext) { status ->
            if (status == android.speech.tts.TextToSpeech.SUCCESS) {
                ttsEngine?.language = locale
                ttsEngine?.speak(
                    text,
                    android.speech.tts.TextToSpeech.QUEUE_FLUSH,
                    null,
                    "v2n_tts_${System.currentTimeMillis()}"
                )
            }
        }
        invoke.resolve(JSObject().apply { put("ok", true) })
    }

    @Command
    fun installApk(invoke: Invoke) {
        val args = invoke.parseArgs(InstallApkArgs::class.java)
        val apkFile = File(args.apkPath)
        if (!apkFile.exists() || apkFile.length() == 0L) {
            invoke.reject("Fichier APK introuvable : ${args.apkPath}")
            return
        }

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O &&
            !activity.packageManager.canRequestPackageInstalls()
        ) {
            try {
                val settingsIntent = Intent(
                    Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                    Uri.parse("package:${activity.packageName}")
                ).apply {
                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                }
                activity.startActivity(settingsIntent)
            } catch (_: Throwable) {
            }
            invoke.reject("Autorise « Installer des applis inconnues » pour voice2Notes puis relance la mise à jour.")
            return
        }

        try {
            val contentUri = FileProvider.getUriForFile(
                activity,
                "${activity.packageName}.v2n.fileprovider",
                apkFile
            )
            val installIntent = Intent(Intent.ACTION_VIEW).apply {
                setDataAndType(contentUri, "application/vnd.android.package-archive")
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            activity.startActivity(installIntent)
            invoke.resolve(JSObject().apply { put("ok", true) })
        } catch (err: Throwable) {
            invoke.reject("Impossible de lancer l'installation APK : ${err.message}")
        }
    }

    override fun onUtterance(text: String, isFinal: Boolean) {
        val payload = JSObject().apply {
            put("text", text)
            put("isFinal", isFinal)
        }
        trigger("utterance", payload)
    }

    override fun onRecordingStateChanged(listening: Boolean, audioFilePath: String?) {
        val payload = JSObject().apply {
            put("listening", listening)
            put("audioFilePath", audioFilePath)
        }
        trigger("recordingStateChanged", payload)
    }

    override fun onAudioLevel(level: Float) {
        val payload = JSObject().apply {
            put("level", level.toDouble())
        }
        trigger("audioLevel", payload)
    }

    private fun buildStatusObject(listening: Boolean): JSObject {
        val granted = ContextCompat.checkSelfPermission(
            activity,
            Manifest.permission.RECORD_AUDIO
        ) == PackageManager.PERMISSION_GRANTED
        return JSObject().apply {
            put("listening", listening)
            put("audioFilePath", VoiceEventBus.lastAudioPath)
            put("permissionGranted", granted)
            put("platformSupported", true)
        }
    }
}
