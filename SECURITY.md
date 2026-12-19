# Security Policy

## Supported versions

Only the latest DevFlip release for Salesforce receives security fixes.

| Version | Supported |
| ------- | --------- |
| 1.1.x (latest) | Yes |
| Older | No |

## Reporting a vulnerability

Please report security problems privately. Do not open a public issue.

- Use **GitHub private vulnerability reporting**: the repository's **Security** tab, then **Report a vulnerability**.
- If that is not available, email **andjelkadzida@gmail.com** with the subject "DevFlip security".

Include the browser and version, the DevFlip version, the steps to reproduce, and your assessment of the impact. Please do not include session cookies, access tokens, `aura.token` values or `Authorization` headers in a report. Remove them first, or replace them with a placeholder.

What to expect:

- An acknowledgement within 5 working days.
- An assessment and a plan within 14 days.
- A fixed release, and credit if you want it, once users can update.

Please give me a reasonable chance to release a fix before you disclose the problem publicly.

## What DevFlip accesses

This is the surface worth reviewing:

- **Session cookie.** DevFlip reads the browser's existing Salesforce `sid` cookie for the org in the active tab, only when you press the shortcut or click Run. It never asks for, enters or stores a password.
- **Network.** It calls only that org's own Salesforce hosts (REST and Metadata API). It sends nothing to any other server and has no analytics, remote code or third-party libraries.
- **Page access.** It shows a status message in the active Salesforce tab and may open the org's Setup page in a background tab to switch on Developer Console, then closes it.
- **Storage.** It stores your options, the last run log, and per-org memory (API version, a Setup page address, whether Developer Console was on) in the browser's extension storage. The session cookie value is not stored.
- **Changes it makes.** Developer Console on, "Store Only Aggregated Code Coverage" off, Lightning Web Security off. Each one only when you have it ticked in the popup.

## In scope

- Anything that lets a web page or another extension trigger DevFlip or read its data.
- Leaking the session cookie or other secrets to logs, storage, notifications or the network.
- Sending requests to hosts other than the org's Salesforce hosts.
- Changing settings you did not select.

## Out of scope

- Problems in Salesforce itself (report them to Salesforce).
- Someone who already controls your browser profile or machine.
- A Salesforce admin being able to change the same settings by hand.
