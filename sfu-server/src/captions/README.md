<!-- //// Neoffice — added file (no upstream equivalent) -->
# Live captions, translated

Each person in a call can read what the others say, in the language they choose.
The SFU cuts each microphone into phrases, sends a phrase once to a
speech-to-text engine, then once per language to a language model, and gives each
reader the text in their own language.

* **No decoding, no extra process.** The Opus packets are wrapped in Ogg as they
  are; the pauses are found with the audio level each packet carries (RFC 6464).
* **Nobody is read without saying yes** (`stt:voice`), and only while somebody
  reads. Turning captions on for oneself is not a yes for one's own voice.
* **Nothing is kept.** No file, no text in a log: only counts and delays
  (`captions off: … end of speech to screen … ms`).
* **End-to-end encrypted rooms are refused**: the SFU cannot hear them.
* **The assistant goes first**: two phrases and four translations at once for the
  whole SFU, translations at a lower priority; a phrase older than 10 s is dropped.
* **A phrase that could not be translated is shown as it was said**, never lost.

Without `CAPTIONS_STT_URL` and `CAPTIONS_LLM_URL` every event answers
`captions_unavailable` and `/health` says `features.captions: false`. Point them
at engines you run yourself: what is said in a private meeting goes there.

| event | from | payload | answer |
|---|---|---|---|
| `stt:get_state` | client | `{}` | the view below |
| `stt:toggle` | client | `{ enabled, language }` | the view |
| `stt:voice` | client | `{ allowed }` | the view |
| `stt:state` | SFU, to the room | `active`, `startedBy`, `voices`, `working` | |
| `stt:segment` | SFU, to each reader | `{ roomId, segment }` | |

View: `{ success, available, active, startedBy, voices, working, language, voice }`.
`language` is `original` (as spoken) or one of `fr de it en es pt`; `voice` is
`allowed`, `refused` or `unanswered`. A refusal is `{ success: false, error }`:
`captions_unavailable`, `e2ee_room`, `language_required` (a client that sends no
language cannot ask for agreements either), `not_allowed`, `not_in_room`,
`rate_limited`, `too_many_voices`.

A segment with `isFinal: false` replaces the previous one of the same person; an
empty final text takes it away.
