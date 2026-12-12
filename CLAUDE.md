# webtools

Web-based tools co-created with AI. Each tool lives in its own top-level
folder and is fully self-contained.

## Repo layout

```
/                 repo root: README, LICENSE, this file
/index.html       landing page for GitHub Pages, linking each tool
/next-stop/       road-trip app: next exit, gas and rest stops ahead on the route (see its CLAUDE.md and PLAN.md)
/sound-meter/     decibels from the microphone and a scrolling spectrogram (see its CLAUDE.md and PLAN.md)
```

## Conventions for every tool

- **One folder per tool.** Nothing in one tool's folder may import from another's.
  If code is ever worth sharing, we will create a `/shared` folder deliberately.
- **Static and build-free by default.** A tool must run by serving its folder with
  any static file server and opening `index.html`. No bundler, no transpiler, no
  `npm install` needed to use it. Third-party libraries are vendored into the tool's
  `vendor/` folder at a pinned version (no CDN at runtime, so tools work offline).
- **Phones first.** Most of these are used on a phone: large tap targets, readable
  at arm's length, and no hover-only controls.
- **Free, keyless services only** unless we decide otherwise for a tool. Say which
  services a tool calls in its CLAUDE.md, and credit them in the tool where their
  terms ask for it (e.g. OpenStreetMap).
- **Each tool folder has its own `CLAUDE.md`** (architecture, conventions, how to
  verify) and, while in active development, a `PLAN.md` (roadmap and open questions).
  Read both before changing a tool. Keep them current: when a decision in PLAN.md is
  made or changed, update the file in the same commit as the code.
- **No copyrighted assets.** Icons, images and text are made by us or generated in code.
- **Privacy.** Location and other personal data stay on the device (localStorage);
  send to a service only what it needs to answer (e.g. coordinates for a route).

## Running a tool locally

```
cd <tool-folder>
python3 -m http.server 8000     # then open http://localhost:8000
```

ES modules do not load from `file://`, so always use a server. Geolocation, the
service worker and the wake lock need a secure origin: `localhost` or HTTPS (GitHub
Pages is HTTPS).

## Verifying changes

Never report a change as working on the strength of reading the code. Run the tool
in a real browser (headless Chromium via Playwright is fine), check the console for
errors, and look at a screenshot. Each tool's CLAUDE.md lists its own checks.

## Git

- Small, focused commits with a message that says what changed and why.
- When a substantial change is ready to test (it runs, the checks in the tool's
  CLAUDE.md have been done, and its docs are current), push it and open a pull
  request without waiting to be asked. Put what changed, how it was checked, and
  how to try it in the description. If a pull request for the branch is already
  open, push to it and update its description instead of opening another.
- **The owner merges a pull request as soon as it is opened**, to test it on the
  phone from GitHub Pages, unless they say otherwise. So treat each pull request as
  done once opened: before pushing follow-up work, check whether it was merged
  (`gh api repos/ericlindsey/webtools/pulls/<n> --jq .merged`). If it was, start
  the branch again from the latest `main`, bring over any commits that did not make
  it in, and open a new pull request for them. Never assume a push to a merged
  branch reached `main`.
- Do not watch CI or pull request comments: this repo does not use them. The
  owner tests the pull request and reports problems in the conversation.
