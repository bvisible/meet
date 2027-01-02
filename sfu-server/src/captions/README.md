<!-- //// Neoffice — added file (no upstream equivalent) -->
# Live captions, translated

Each person in a call can read what the others say, in the language they choose.
The SFU cuts each microphone into phrases, sends a phrase once to a
speech-to-text engine, then once per language to a language model, and gives each
reader the text in their own language. A reader who asks for it (`hears`) also
hears that text, said by one of two voices.

* **No decoding, no extra process.** The Opus packets are wrapped in Ogg as they
  are; the pauses are found with the audio level each packet carries (RFC 6464).
* **A phrase ends after 0.75 s of silence**, less and less from 8 s of speech on
  (0.25 s at 9 s), 20 s at most. It is recognised from 0.3 s of silence on, and that
  is thrown away if the person goes on: waiting longer costs the readers nothing.
  Counted on 200 recorded turns: with 0.5 s, 118 phrases out of 350 were cut in the
  middle of a sentence, now 63 out of 282. The price: in a long speech, one phrase in
  ten is 1.7 s longer than before.
* **Nobody is read without saying yes** (`stt:voice`), and only while somebody
  reads. Turning captions on for oneself is not a yes for one's own voice.
* **Nothing is kept.** No file, no text in a log: only counts and delays
  (`captions off: … end of speech to screen … ms`).
* **End-to-end encrypted rooms are refused**: the SFU cannot hear them.
* **The assistant goes first**: two phrases and four translations at once for the
  whole SFU, translations at a lower priority; a phrase older than 10 s is dropped.
* **A phrase that could not be translated is shown as it was said**, never lost.
* **The first name of somebody present is written as they write it** (`names.ts`):
  the recogniser hears « Stéphane » for Stefan. Only when it sounds exactly the same.
* **The translator gets one phrase at a time**, but for the case below. Told the two
  before each time, it put 12 phrases right out of 232 and spoilt 3, one of them in the
  wrong language. Given two to five with the instruction of the phone interpreter, it is
  out of the reader's language 8 times out of 360 when somebody speaks another one than
  they read.
* **The second half of a long sentence is translated with the first one shown.** Somebody
  who goes on sooner than 0.75 s was cut by the rule of the long phrases, not by a silence
  of theirs: about one phrase in seven on recorded turns. Read blind on 264 translations of
  such halves, 31 were better and 10 worse, for 0.05 to 0.16 s more. After a silence of the
  person it spoilt as many as it repaired: those stay alone. The last phrase of each person
  is held in memory for that, until their next one or until they are no longer read.
* **The instruction is left as it is.** Told that a word has the meaning it has at work, the
  translator no longer says « coins » for the « pièces » of an order, and spoils as many
  phrases elsewhere (278 read: 8 better, 10 worse, one first name lost).
* **One voice at a time in somebody's ear**: in each language a phrase waits for
  the end of the one being heard. The text never waits, and a voice that does not
  answer leaves the captions as they are (`speech: silent`).
* **What was said in the listener's own language is not said again**: they heard it. The
  translator rewords some of it: more than half of the words in common, numbers apart, is
  the same language (403 phrases out of 405 on real French, German and Italian voices; no
  real translation in 2,315).
* **A phrase the translator gave back untranslated is asked again.** It did so for
  9 phrases out of 1,229 (Italian to French, German to Italian). A phrase cannot be both
  French and Italian: when it also comes back unchanged from the language the person
  reads, that is the one they spoke, and the second question says so, with examples said in
  that language. It is a model: the same question does not always get the same answer.
  Without those examples 8 out of 226 came back once more, with them none in 627. It comes
  0.4 s later (0.7 s at 90 %). Somebody who does speak the listener's language
  while reading another costs one more question, 0.2 s. Nothing can be told of a person who
  reads no translation: their phrase stays as it came back.

Without `CAPTIONS_STT_URL` and `CAPTIONS_LLM_URL` every event answers
`captions_unavailable` and `/health` says `features.captions: false`. Point them
at engines you run yourself: what is said in a private meeting goes there.

Without `CAPTIONS_SPEAK_URL` captions are read and not heard (`speech: none`). It
is a WebSocket address (`ws://…`): it receives `{ text, voice: woman|man, language }`
and answers with 16-bit mono sound at 16 kHz, as it is made, then closes (1000).
Any other closing is a failure.

| event | from | payload | answer |
|---|---|---|---|
| `stt:get_state` | client | `{}` | the view below |
| `stt:toggle` | client | `{ enabled, language, hears? }` | the view |
| `stt:voice` | client | `{ allowed, session?, spokenBy? }` | the view |
| `stt:state` | SFU, to the room | `active`, `startedBy`, `startedToHear`, `voices`, `working`, `session`, `speech` | |
| `stt:segment` | SFU, to each reader | `{ roomId, segment }` | |
| `stt:speech` | SFU, to each one who hears | `{ roomId, participantId, phrase, audio, last }` | |

View: `{ success, available, active, startedBy, startedToHear, voices, working, session, speech,
language, hears, voice, spokenBy }`.
`language` is `original` (as spoken) or one of `fr de it en es pt`; `voice` is
`allowed`, `refused` or `unanswered`. A refusal is `{ success: false, error }`:
`captions_unavailable`, `e2ee_room`, `language_required` (a client that sends no
language cannot ask for agreements either), `not_allowed`, `not_in_room`,
`rate_limited`, `too_many_voices`.

A segment with `isFinal: false` replaces the previous one of the same person; an
empty final text takes it away. `translated` says that it was said in another
language.

`stt:speech` carries the sound of one phrase in pieces, one phrase after the other;
`last: true` (no sound) ends it, also when it is cut short. `spokenBy` is `woman` or
`man`: each person chooses the voice that speaks for them, `woman` until they do.
