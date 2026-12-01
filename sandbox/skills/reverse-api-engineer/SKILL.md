---
name: reverse-api-engineer
description: Turn a website's private HTTP API into a typed, runnable client (Python, TypeScript, Go and others) with the reverse_api_* tools. A headless browser works through a task while the site's real network traffic is recorded, then a model writes the client. Use when the work needs data or actions from a site that has no public API, or whose public one lacks what the browser can do. Skip it when an official API or SDK already covers the task.
---

# Reverse API Engineer

Adapted from the skill in [kalil0321/reverse-api-engineer](https://github.com/kalil0321/reverse-api-engineer) (MIT, © 2025 kalil0321) for a Fleetwright session: the tools below are an MCP server over the same CLI, and this session has no screen and no one at the keyboard.

What is true here, and differs from the CLI's own instructions:

- The browser is this image's Chromium, **headless, with no sign-ins**. Nobody can accept a Chrome connection prompt, solve a captcha or type a 2FA code. A site that needs any of those cannot be captured from this session; say so rather than trying.
- Each run spends model tokens from **this session's account**. The cost is in the result; tell the person what it was.
- Runs and recordings are kept in this session's own volume, not in `/work`. A recording holds the site's cookies and tokens: never copy one into the workspace, a commit, an issue or a message.

## 1. Reuse an earlier run when one exists

`reverse_api_runs` with a `search` for the site or the task. For a candidate, `reverse_api_show`:

- `file_count > 0`: a client was written. Check it (step 4) and reuse it if it covers the task.
- `har_entries > 0`: the traffic was recorded. Improve the client with `reverse_api_engineer` (step 5) instead of browsing again.
- Neither: capture again.

## 2. Capture

`reverse_api_capture` with a `goal` and a starting `url`. Write the goal as the data wanted, not the clicks: "open roles with title, location and team, every page of results" works better than "click the jobs tab".

It returns a job at once and takes several minutes. Only one job runs at a time, and the tool refuses a second rather than repeat the work and the cost.

## 3. Follow it

`reverse_api_status` with the job, every minute or two. Do other work in between rather than calling it in a tight loop.

When it has ended, the result has:

| Field | Meaning |
|---|---|
| `status` | `ok` or `error` |
| `run_id` | for `reverse_api_engineer` and `reverse_api_show` |
| `script_path` | the generated client, beside its `README.md` |
| `har_path` | the recording |
| `usage.total_cost_usd` | the model's cost; report it |
| `error_kind` | on failure: `network`, `engine_failure`, `config_invalid` and so on |

The client is also copied into `./scripts/<name>/` in the working directory. `reverse_api_stop` ends a job that is going nowhere, along with its browser and its model.

## 4. Check the client

It is model-written code. Read it and its `README.md` before running anything. Then run it with the language's own tool (`python3 scripts/<name>/example_usage.py`, for instance) and check that the output holds real data from the site, not only a 200. Install what it needs into `/work/.tools`, where installs survive a restart.

## 5. Iterate on the same recording

`reverse_api_engineer` with the `run_id` and a `goal` ("add pagination and a typed Job model") layers the change on the existing client. `fresh: true` writes it again from the recording alone. When the recording itself is missing an endpoint, capture again with a more specific goal.

## 6. Hand it over

Adapt names and types to the codebase it is going into, and keep the generated `README.md` as usage notes. Say which endpoints it wraps and how it authenticates (cookies, bearer token, CSRF token), because captured credentials expire.

## Boundaries

- Only sites the person is allowed to use, within their terms and rate limits.
- No captcha solving, no login with credentials the person did not give for this, and nothing that works around a site's bot protection.
- A recording never leaves this session's volume.
