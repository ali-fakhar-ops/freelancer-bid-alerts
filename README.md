# Freelancer.com Bid Alerts

An automation that watches Freelancer.com for new projects that match my skills, filters out low-quality clients, has AI judge each project's fit and draft a tailored bid, and emails me a ranked shortlist every two hours.

Built with **Google Apps Script**, the **Freelancer.com API** and **Google Gemini**. It runs on Google's free infrastructure, with no servers and no paid tools.

![Sample alert email](sample-alert.png)
*Sample alert (demo data).*

## The problem

Finding good projects on a freelance marketplace means checking search pages all day, opening dozens of listings, looking up each client's reputation and writing a fresh proposal every time. Most listings are a poor fit, and the good ones collect bids fast.

## What it does

Every 2 hours, with no one touching it:

1. **Collects** the latest active projects in my skill categories from the Freelancer.com API.
2. **Filters** out clients with no reviews or a rating below 4 stars, plus projects in excluded currencies.
3. **Scores** each remaining project from 1 to 10 for fit using Gemini, with a one-line reason.
4. **Drafts** a ready-to-edit bid for strong matches (7+), using only real facts from my profile.
5. **Emails** one digest, best fit first, with budget, client rating, bid count, the draft bid and a one-click link to the project.

## How it works

```
Time trigger (every 2 hours)
   └─▶ Freelancer.com API ─ new projects in my skills
         └─▶ Rule filters ─ client rating, reviews, currency   (cheap checks first)
               └─▶ Gemini ─ fit score, reason, draft bid
                     └─▶ Email ─ ranked digest, best fit first
```

## Design choices

- **Cheap checks before AI.** Rule-based filters run first, so the AI only sees projects worth evaluating. That keeps the whole thing inside Gemini's free tier.
- **Built around free-tier limits.** AI calls are paced, capped per run and stopped before Apps Script's 6-minute limit. Anything unfinished rolls over to the next run instead of being lost.
- **Model fallback.** If a Gemini model is busy, the script waits, retries and then falls back to backup models.
- **No made-up claims.** The AI may only use a fixed list of profile facts. When a client asks something the profile doesn't cover, such as an hourly rate, it leaves a bracketed placeholder instead of guessing.
- **No duplicates.** Seen project IDs are stored, so nothing is emailed twice.
- **Human in the loop.** The automation drafts and I decide. Every bid is reviewed before it's sent.

## Setup

1. Create a new project at [script.google.com](https://script.google.com) and paste in `Code.gs`.
2. Edit `CONFIG` (email, skills, filters) and `PITCH` (your profile facts) at the top of the file.
3. Go to **Project Settings → Script Properties** and add:
   - `FREELANCER_TOKEN`: your Freelancer.com OAuth access token
   - `GEMINI_API_KEY`: a Gemini API key from [aistudio.google.com](https://aistudio.google.com)
4. Run `testSetup()` to check both keys and your skill list.
5. Run `testRun()` to receive one sample alert.
6. Run `installTrigger()` to start the 2-hour schedule. `removeTrigger()` stops it.

API keys live in Script Properties, never in the code.

## Main settings

| Setting | Default | What it does |
|---|---|---|
| `MIN_CLIENT_RATING` | `4.0` | Skip clients rated below this |
| `SKIP_CLIENTS_WITHOUT_REVIEWS` | `true` | Skip brand-new clients with no reviews |
| `SKIP_CURRENCIES` | `['INR']` | Skip projects priced in these currencies |
| `MIN_FIT_SCORE` | `7` | Only projects scoring this or higher reach the inbox |
| `DIGEST` | `true` | One summary email per run instead of one email per project |
| `MAX_AI_CALLS_PER_RUN` | `20` | AI checks per run; extras wait for the next run |

## Tech

Google Apps Script (JavaScript) · Freelancer.com REST API · Google Gemini API · Gmail · Apps Script time triggers, Cache and Properties services

## Want something like this for your business?

I build automations like this for small businesses: lead and enquiry alerts, inbox triage, CRM updates and self-updating reports. Book a free 20-minute call at **[opsanchorhq.com](https://opsanchorhq.com)**.
