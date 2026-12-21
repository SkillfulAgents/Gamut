# Decisions

Read this guide before classifying, routing, checking, or scoring text
through the app's decision model.

## Where the Answers Come From

The app answers with the decision model the user picked in Settings, or with
the summarizer model when none is set up or the decision model fails. The app
holds the keys; do not ask the user for an OpenAI or other model key. The
answer's `source` says which one answered: `decision-model` or `summarizer`.
Summarizer probabilities are rougher, so be more careful with thresholds when
`source` is `summarizer`.

## When It Pays

It answers in about a second and returns probabilities and labels, not prose.

Use it in software that runs later on its own: a script, a hook, a scheduled
job, a dashboard's data script. When each new input must be judged by what it
means and a fixed rule cannot settle it, call the decision model from the code.
Routing support tickets is the common case. Keyword rules written from a few
samples match few new tickets and leave most of them unrouted.

Set thresholds so most inputs get an answer:

- Take the top label when its probability clearly leads, for example above
  0.6 and at least 0.2 ahead of the next label.
- Otherwise send the input to review.
- Send it to review on an error or a refused answer. Never guess.
- A threshold near 0.9 sends most inputs to review and defeats the point.

It also pays in your own work:

- A list of more than about 20 items judged by meaning, where no keyword
  settles it.
- Finding which of many folders or files could hold something in a large
  drive, when names and grep do not settle it. Ask about one folder level at
  a time, using names only.
- Recurring work: when the same kind of judgment will come back, save a small
  helper script in the workspace and reuse it next time.

Skip it when:

- There are only a few items. Judge them yourself.
- A keyword or an exact string settles it.
- You need extracted fields, an explanation, or written text.
- It is a single judgment in conversation. Decide yourself.

## One Yes/No Question From the Shell

```bash
python3 /opt/gamut/bin/decide.py \
  --yesno 'Does the customer ask for money back?' \
  --state 'I was charged twice for my order. Please fix this today.'
```

Without `--state`, it reads the text from stdin. It prints the answer as JSON
and exits `1` with the reason on stderr when the app gives no answer:

```json
{"source": "decision-model", "answers": {"answer": {"type": "yesno", "probability": 0.91}}}
```

For hooks that block on the answer, see `/opt/gamut/docs/hooks.md`.

## Several Questions From Python

To ask a choice or score question, or several questions about the same text
in one call, use the `decide` function that `decide.py` is built on:

```python
import sys
sys.path.insert(0, "/opt/gamut/bin")
from gamut_host import HostError, decide

result = decide({
    "state": "I was charged twice for my order. Please fix this today.",
    "questions": {
        "department": {
            "type": "choice",
            "instructions": "Which department should handle this message?",
            "options": {
                "billing": "Payments, invoices, and refunds.",
                "technical": "Problems using the product.",
                "other": "Anything else.",
            },
        },
        "refund_requested": {"type": "yesno", "instructions": "Does the customer ask for money back?"},
        "urgency": {
            "type": "score",
            "instructions": "How urgent is this message?",
            "levels": ["Can wait a week.", "Should be handled this week.", "Needs action today."],
        },
    },
})
```

`decide` raises `HostError` with the reason when the app gives no answer.

A request has two parts:

- `state`: the text to judge, or a JSON object or array. Up to 20,000
  characters. Images are not supported.
- `questions`: 1 to 5 questions, keyed by a name that starts with a letter
  and has only letters, digits, and `_`.

| Type | Use it to | Extra field | Answer |
|---|---|---|---|
| `yesno` | Check whether a condition is true | none | `probability` of yes, from 0 to 1 |
| `choice` | Pick one option from an unordered set | `options`: 2 to 20, name to description | `choice`, plus `probabilities` by option name and `confidence` |
| `score` | Rate against ordered levels, lowest first | `levels`: 2 to 10 descriptions | `score` (weighted average of level indices from 0), plus `probabilities` per level and `confidence` |

Include a fallback option such as `other` when the options may not cover
every input.

## Answers

`answers` has one entry per question, under the question's name:

```json
{
  "source": "decision-model",
  "answers": {
    "department": {"type": "choice", "choice": "billing", "confidence": 0.93,
                   "probabilities": {"billing": 0.95, "technical": 0.03, "other": 0.02}},
    "refund_requested": {"type": "yesno", "probability": 0.91},
    "urgency": {"type": "score", "score": 1.8, "confidence": 0.7, "probabilities": [0.05, 0.1, 0.85]}
  }
}
```

An answer may be `{"type": "refused"}`; handle it, and never treat it as
probability 0. Probabilities are estimates, not guarantees: pick a threshold
for the task, and send low-confidence cases to the user or a closer look
instead of acting on them.

## Cost

Each call is billed like any other model call, by the provider that answers.
Ask several questions about the same text in one call rather than one call
per question, and reuse saved answers rather than asking again. Before a
batch of more than a few thousand inputs, tell the user.

## Errors

- `400`: the request does not match the shape above (too long, too many
  questions, a bad name). The message says which.
- `401`: the app did not accept this agent's token. Report it; do not
  look for another key.
- `502`: neither the decision model nor the summarizer model could answer.
  Retry once later, then report it.
