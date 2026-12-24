/**
 * Largest audio upload `/api/voice` will hand to the transcription provider.
 *
 * 4 MB is roughly four minutes of the widget's MediaRecorder output at
 * 128 kbps (and far more at the ~32 kbps Opus most browsers produce), which is
 * plenty for a spoken feedback note. It is also just under the 4.5 MB request
 * body limit of the serverless platform, so nothing larger could arrive intact
 * anyway.
 */
export const MAX_VOICE_AUDIO_BYTES = 4 * 1024 * 1024

/**
 * Whole-request ceiling checked against Content-Length before the multipart
 * body is parsed: the audio plus generous room for the text fields and
 * multipart framing.
 */
export const MAX_VOICE_REQUEST_BYTES = MAX_VOICE_AUDIO_BYTES + 64 * 1024
