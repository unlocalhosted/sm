# The exit gate of `sm fault`

Three fixes from `bench/recall` that `sm check` 0.14.0 does not report, each needing a request to go wrong. For each,
the real component is built as it was before the fix and after it, with no backend, and `sm fault run` runs on each
three times. Pass: reported 3 of 3 before and 0 of 3 after.

| Fix | Fault | Finding before the fix | Before | After |
| --- | --- | --- | --- | --- |
| supabase `1bd15e4` InvoicesSettings | reverse-order | `sm/runtime-stale-view`: page 1 drawn, then page 2's older answer drawn over it | 3/3 | 0/3 |
| supabase `dfc8793` UtilityTabResults | double-trigger | `sm/runtime-duplicate-mutation`: `POST /api/ai/sql/debug` sent twice | 3/3 | 0/3 |
| plane `ae2e1a4` DeleteIssueModal | fail-once | `sm/runtime-unhandled-failure`: the delete failed, nothing caught it, the dialog says nothing | 3/3 | 0/3 |

Run on 2026-12-06 on vm-agent (Chromium 1255, Playwright 1.65.1). Raw runs: `results.json`.

## Real files and stand-ins

`fixes/<name>/fix.json` lists the files taken from git byte for byte (`files`) and the imports sent to hand-written
stand-ins (`stubs`). No app file is edited. An import with neither fails the build.

- **supabase-invoices**: real component, table and fetch wrapper. Stand-ins: `@supabase/ui`, the store hook, the API
  address, two helpers. React 18, where the app had 17.
- **supabase-debug**: real panel, debug mutation (TanStack Query 4), error check and fetch wrapper. Stand-ins: the UI
  kit's button, the editor's state (one snippet whose run failed), flags, the auth client. React 18, where the app had 17.
- **plane-delete**: real dialog, `@plane/ui` button, toast hook, provider and toasts; Headless UI, lucide and React at
  the app's locked versions. `onSubmit` is a prop in the app; here it sends one DELETE and rejects when it fails, as
  the app's issue service does.

The bench labels plane `ae2e1a4` a stuck wait. The diff shows the `finally` was already there; what the fix adds is
the `catch` and the toasts.

## Run it

On a machine with Playwright's Chromium (not the laptop):

```sh
mkdir -p repos && for r in supabase/supabase makeplane/plane; do git init -q repos/${r#*/} && git -C repos/${r#*/} remote add origin https://github.com/$r; done
git -C repos/supabase fetch --depth=2 --filter=blob:none origin 1bd15e474809f059f038048bc47a9263202a5467 dfc8793eb3bd4845e3f65ae541d5c1aa96441d87
git -C repos/plane fetch --depth=2 --filter=blob:none origin ae2e1a4b64a57099c66d87c24b377ac568935cbd
(cd bench/fault && npm i) && SM_REPOS=$PWD/repos node bench/fault/gate.mjs
```
