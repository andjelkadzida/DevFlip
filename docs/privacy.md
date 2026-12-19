---
layout: default
title: Privacy Policy - DevFlip for Salesforce
---

# Privacy Policy for DevFlip for Salesforce

**Effective date:** December 19, 2026

DevFlip for Salesforce ("DevFlip") helps users change development-related
settings in the Salesforce organization currently open in their browser.

## Information the extension accesses

When the user chooses to run DevFlip, the extension may access:

- The Salesforce `sid` session cookie for the organization currently open in
  the active tab, to authenticate requests made directly to Salesforce.
- Salesforce Setup page content, to find the Developer Console setting,
  change it, and confirm whether the change succeeded.
- Salesforce organization settings and Metadata API responses needed to
  perform the requested changes.
- Extension preferences, cache data, and the most recent run log stored
  locally in the browser.

DevFlip does not request or access Salesforce passwords.

## How information is used

The information described above is used only to:

- Enable the Developer Console when requested.
- Disable aggregated Apex code coverage when requested.
- Disable Lightning Web Security when requested.
- Remember the user's extension preferences and organization-specific
  technical information needed to perform those actions.
- Show the result of the most recent operation through the extension popup,
  page notification, toolbar badge, or system notification.

## Storage and transmission

Salesforce authentication information is read only while the extension is
performing a user-requested operation. Extension preferences, recent status
logs, and limited per-organization cache data are stored locally by the
browser's extension storage.

DevFlip sends requests directly to the user's Salesforce organization. The
developer does not receive, collect, upload, or store Salesforce cookies,
Salesforce page content, organization data, or operation logs on an external
server.

DevFlip does not send user data to third-party analytics, advertising,
marketing, or tracking services.

## Data sharing and sale

DevFlip does not sell, rent, disclose, or transfer user data to the developer
or third parties.

## Data retention and deletion

Locally stored preferences, cache data, and the last-run log remain in the
browser until the user clears the extension's storage, resets its data,
uninstalls the extension, or replaces the stored values during later use.

Users can delete this local data by removing DevFlip from their browser or by
clearing the extension's site/storage data through the browser.

## Permissions

DevFlip uses:

- **Cookies:** To read the Salesforce session cookie and authenticate direct
  requests to the current organization.
- **Scripting:** To interact with Salesforce Setup only when needed and to
  display operation results in the Salesforce tab.
- **Storage:** To retain local preferences, organization-specific cache data,
  and the latest operation log.
- **Notifications:** To report whether a requested operation succeeded or
  failed.
- **Host permissions for Salesforce domains:** To communicate with Salesforce
  and access Salesforce Setup in the supported Salesforce domain families.

## Changes to this policy

This policy may be updated if DevFlip's functionality or data practices
change. The effective date at the top of this policy will be updated when a
revision is published.

## Contact

For privacy questions, contact the publisher through the support channel listed on the extension's browser-store listing.
