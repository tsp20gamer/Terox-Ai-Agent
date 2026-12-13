package com.jarvis.phone

import android.app.Activity
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleOwner
import app.tauri.plugin.JSObject

/** One foreground utterance at a time. All calls and recognition callbacks run on the main thread. */
internal class OnDeviceVoiceInput(
    private val activity: Activity,
    private val canListen: () -> Boolean = { AssistInbox.shown },
) {
    private val handler = Handler(Looper.getMainLooper())
    private val lifecycle = (activity as? LifecycleOwner)?.lifecycle
    private val activityObserver = object : DefaultLifecycleObserver {
        override fun onStop(owner: LifecycleOwner) { close() }
    }
    private var recognizer: SpeechRecognizer? = null
    private var session = 0
    private var state = "idle"
    private var text = ""
    private var message = ""
    private val listenLimit = Runnable { stop() }
    private val resultLimit = Runnable { finish("error", message = "Android speech recognition timed out.") }

    fun available(): Boolean = Build.VERSION.SDK_INT >= Build.VERSION_CODES.S &&
        SpeechRecognizer.isOnDeviceRecognitionAvailable(activity)

    fun command(action: String, id: Int): JSObject {
        if (action == "start") return start()
        if (id != session) return reply("idle")
        when (action) {
            "poll" -> Unit
            "stop" -> stop()
            "cancel" -> close()
            else -> return reply("error", message = "Unknown voice input action.")
        }
        return reply(state, session, text, message)
    }

    private fun start(): JSObject {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S || !available()) return reply("unavailable")
        if (activity.isFinishing || activity.isDestroyed ||
            lifecycle?.currentState?.isAtLeast(Lifecycle.State.STARTED) == false ||
            !canListen()) {
            return reply("error", message = "Open TEROX before using voice input.")
        }
        close()
        val id = ++session
        state = "listening"
        lifecycle?.addObserver(activityObserver)
        try {
            recognizer = SpeechRecognizer.createOnDeviceSpeechRecognizer(activity).also { engine ->
                engine.setRecognitionListener(object : RecognitionListener {
                    override fun onResults(results: Bundle?) {
                        if (session == id && recognizer === engine) {
                            val result = results?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)
                                ?.firstOrNull()?.trim().orEmpty()
                            finish("done", result)
                        }
                    }

                    override fun onError(error: Int) {
                        if (session != id || recognizer !== engine) return
                        when (error) {
                            SpeechRecognizer.ERROR_NO_MATCH, SpeechRecognizer.ERROR_SPEECH_TIMEOUT -> finish("done")
                            SpeechRecognizer.ERROR_LANGUAGE_NOT_SUPPORTED,
                            SpeechRecognizer.ERROR_LANGUAGE_UNAVAILABLE ->
                                finish("error", message = "Enable or download your language for offline speech recognition in Android settings.")
                            SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS ->
                                finish("error", message = "Allow microphone access in Android settings to use voice input.")
                            else -> finish("error", message = "Android speech recognition failed (code $error).")
                        }
                    }

                    override fun onReadyForSpeech(params: Bundle?) = Unit
                    override fun onBeginningOfSpeech() = Unit
                    override fun onRmsChanged(rmsdB: Float) = Unit
                    override fun onBufferReceived(buffer: ByteArray?) = Unit
                    override fun onPartialResults(partialResults: Bundle?) = Unit
                    override fun onEvent(eventType: Int, params: Bundle?) = Unit
                    override fun onEndOfSpeech() {
                        if (session != id || recognizer !== engine || state != "listening") return
                        awaitResult()
                    }
                })
            }
            recognizer?.startListening(Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
                putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
                putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1)
                putExtra(RecognizerIntent.EXTRA_PREFER_OFFLINE, true)
            })
            handler.postDelayed(listenLimit, 30_000)
        } catch (_: RuntimeException) {
            finish("error", message = "Could not start on-device speech recognition.")
        }
        return reply(state, session, text, message)
    }

    private fun stop() {
        if (state != "listening") return
        awaitResult()
        try {
            recognizer?.stopListening()
        } catch (_: RuntimeException) {
            finish("error", message = "Could not finish on-device speech recognition.")
        }
    }

    private fun awaitResult() {
        state = "processing"
        handler.removeCallbacks(listenLimit)
        handler.postDelayed(resultLimit, 4_000)
    }

    private fun finish(state: String, text: String = "", message: String = "") {
        handler.removeCallbacks(listenLimit)
        handler.removeCallbacks(resultLimit)
        val engine = recognizer
        recognizer = null
        this.state = state
        this.text = text
        this.message = message
        lifecycle?.removeObserver(activityObserver)
        engine?.destroy()
    }

    fun close() = finish("idle")

    companion object {
        fun reply(state: String, session: Int = 0, text: String = "", message: String = "") =
            JSObject().apply {
                put("state", state)
                put("session", session)
                put("text", text)
                put("message", message)
            }
    }
}
