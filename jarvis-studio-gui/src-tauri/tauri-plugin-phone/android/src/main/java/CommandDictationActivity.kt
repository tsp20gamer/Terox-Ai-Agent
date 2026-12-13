package com.jarvis.phone

import android.Manifest
import android.app.Activity
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.text.Editable
import android.text.InputFilter
import android.text.InputType
import android.text.TextWatcher
import android.view.Gravity
import android.view.WindowManager
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import java.util.UUID
import kotlin.math.roundToInt

/** The user opens this translucent foreground activity by tapping Speak message. */
internal class CommandDictationActivity : Activity() {
    private val handler = Handler(Looper.getMainLooper())
    private val voice = OnDeviceVoiceInput(this) { hasWindowFocus() }
    private lateinit var input: EditText
    private lateinit var status: TextView
    private lateinit var mic: TextView
    private lateinit var review: TextView
    private var voiceSession: Int? = null
    private var sessionId: String? = null
    private var firstFocus = true
    private var permissionOpen = false
    private var startWhenFocused = false

    private val pollVoice = object : Runnable {
        override fun run() {
            val session = voiceSession ?: return
            showVoiceState(voice.command("poll", session))
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val session = active
        if (session == null || session.id != intent.getStringExtra("session")) {
            finish()
            return
        }
        sessionId = session.id
        session.screen = this
        window.addFlags(WindowManager.LayoutParams.FLAG_DIM_BEHIND)
        window.setDimAmount(0.38f)
        val frame = FrameLayout(this)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            window.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_STATE_ALWAYS_HIDDEN)
            WindowCompat.setDecorFitsSystemWindows(window, false)
            ViewCompat.setOnApplyWindowInsetsListener(frame) { view, insets ->
                val safe = insets.getInsets(
                    WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout() or
                        WindowInsetsCompat.Type.ime(),
                )
                view.setPadding(safe.left, safe.top, safe.right, safe.bottom)
                insets
            }
        } else {
            @Suppress("DEPRECATION")
            window.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_STATE_ALWAYS_HIDDEN or
                WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE)
        }
        val card = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            isFocusableInTouchMode = true
            setPadding(dp(16), dp(14), dp(16), dp(16))
            background = rounded("#101916", 22, "#364940")
        }
        val title = caption("Speak message", 20f, "#EAF3EE", bold = true)
        card.addView(title)
        card.addView(caption(session.label.replaceFirstChar { it.uppercase() }, 13f, "#BFCFC6"))
        status = caption("On-device dictation", 13f, "#AAD8F3")
        card.addView(status, LinearLayout.LayoutParams(-1, -2).apply { topMargin = dp(13) })
        input = EditText(this).apply {
            setTextColor(Color.parseColor("#EAF3EE"))
            setHintTextColor(Color.parseColor("#A7B6AD"))
            textSize = 16f
            hint = "Your message"
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_CAP_SENTENCES or InputType.TYPE_TEXT_FLAG_MULTI_LINE
            minLines = 2
            maxLines = 4
            filters = arrayOf(InputFilter.LengthFilter(2000))
            gravity = Gravity.TOP
            setPadding(dp(12), dp(9), dp(12), dp(9))
            background = rounded("#17211D", 12, "#364940")
        }
        card.addView(input, LinearLayout.LayoutParams(-1, -2).apply { topMargin = dp(8) })
        mic = button("Speak again", "#A5EBC4", "#19392B") {
            val current = voiceSession
            if (current == null) requestSpeech() else showVoiceState(voice.command("stop", current))
        }
        card.addView(mic, LinearLayout.LayoutParams(-1, dp(44)).apply { topMargin = dp(9) })
        val actions = LinearLayout(this)
        actions.addView(button("Cancel", "#EAF3EE", "#25352D") { complete(null) },
            LinearLayout.LayoutParams(0, dp(46), 1f).apply { marginEnd = dp(8) })
        review = button("Review message", "#102218", "#91EDB8") {
            val text = input.text.toString().trim()
            if (text.isNotEmpty()) complete(text)
        }.apply { isEnabled = false; alpha = 0.5f }
        actions.addView(review, LinearLayout.LayoutParams(0, dp(46), 2f))
        card.addView(actions, LinearLayout.LayoutParams(-1, -2).apply { topMargin = dp(9) })
        input.addTextChangedListener(object : TextWatcher {
            override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) = Unit
            override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) {
                review.isEnabled = !s.isNullOrBlank()
                review.alpha = if (review.isEnabled) 1f else 0.5f
            }
            override fun afterTextChanged(s: Editable?) = Unit
        })
        val scroll = ScrollView(this).apply { addView(card) }
        frame.addView(scroll, FrameLayout.LayoutParams(-1, -2, Gravity.BOTTOM or Gravity.CENTER_HORIZONTAL).apply {
            setMargins(dp(12), dp(12), dp(12), dp(12))
        })
        setContentView(frame)
        card.requestFocus()
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (!hasFocus || sessionId == null || isFinishing) return
        if (firstFocus || startWhenFocused) {
            firstFocus = false
            startWhenFocused = false
            requestSpeech()
        }
    }

    private fun requestSpeech() {
        if (permissionOpen || !hasWindowFocus()) return
        if (!voice.available()) {
            status.text = "On-device speech is unavailable. You can type your message."
            mic.isEnabled = false
            return
        }
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            permissionOpen = true
            requestPermissions(arrayOf(Manifest.permission.RECORD_AUDIO), MICROPHONE)
            return
        }
        showVoiceState(voice.command("start", 0))
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grants: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grants)
        if (requestCode != MICROPHONE || isFinishing) return
        permissionOpen = false
        if (grants.firstOrNull() == PackageManager.PERMISSION_GRANTED) {
            if (hasWindowFocus()) requestSpeech() else startWhenFocused = true
        } else {
            status.text = "Microphone access is off. You can type your message."
        }
    }

    private fun showVoiceState(reply: org.json.JSONObject) {
        handler.removeCallbacks(pollVoice)
        val state = reply.optString("state")
        val listening = state == "listening"
        val processing = state == "processing"
        if (listening || processing) {
            voiceSession = reply.optInt("session")
            status.text = if (listening) "Listening on this device…" else "Transcribing…"
            mic.text = if (listening) "Finish speaking" else "Transcribing…"
            mic.isEnabled = listening
            handler.postDelayed(pollVoice, 125)
            return
        }
        voiceSession = null
        mic.text = "Speak again"
        mic.isEnabled = true
        val text = reply.optString("text").trim()
        if (text.isNotEmpty()) input.setText(text)
        status.text = when {
            text.isNotEmpty() -> "Review or edit your message."
            state == "error" -> reply.optString("message", "Could not recognize speech.")
            else -> "No speech recognized. Speak again or type your message."
        }
    }

    override fun onStop() {
        super.onStop()
        handler.removeCallbacks(pollVoice)
        voice.close()
        if (voiceSession != null) {
            voiceSession = null
            mic.text = "Speak again"
            mic.isEnabled = true
            status.text = "Dictation paused. Tap Speak again."
        }
    }

    override fun onDestroy() {
        handler.removeCallbacks(pollVoice)
        voice.close()
        takeSession()?.onResult?.invoke(null)
        super.onDestroy()
    }

    private fun takeSession(): Session? {
        val session = active?.takeIf { it.id == sessionId }
        if (session != null) active = null
        return session
    }

    private fun complete(text: String?) {
        val session = takeSession()
        voice.close()
        session?.onResult?.invoke(text)
        finish()
    }

    private fun caption(text: String, size: Float, color: String, bold: Boolean = false) =
        TextView(this).apply {
            this.text = text
            textSize = size
            setTextColor(Color.parseColor(color))
            if (bold) setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL))
        }

    private fun button(text: String, color: String, fill: String, click: () -> Unit) =
        caption(text, 14f, color, bold = true).apply {
            gravity = Gravity.CENTER
            background = rounded(fill, 12)
            setOnClickListener { click() }
        }

    private fun rounded(fill: String, radius: Int, stroke: String? = null) = GradientDrawable().apply {
        setColor(Color.parseColor(fill))
        cornerRadius = dp(radius).toFloat()
        if (stroke != null) setStroke(dp(1), Color.parseColor(stroke))
    }

    private fun dp(value: Int) = (value * resources.displayMetrics.density).roundToInt()

    private class Session(val id: String, val label: String, val onResult: (String?) -> Unit) {
        var screen: CommandDictationActivity? = null
    }

    companion object {
        private const val MICROPHONE = 10
        private var active: Session? = null

        fun open(owner: Activity, label: String, onResult: (String?) -> Unit): String? {
            if (active != null) return null
            val id = UUID.randomUUID().toString()
            active = Session(id, label.take(100), onResult)
            return try {
                owner.startActivity(Intent(owner, CommandDictationActivity::class.java).apply {
                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                    putExtra("session", id)
                })
                id
            } catch (_: RuntimeException) {
                active = null
                null
            }
        }

        fun cancel(id: String) {
            val session = active?.takeIf { it.id == id } ?: return
            active = null
            session.screen?.finish()
        }
    }
}
