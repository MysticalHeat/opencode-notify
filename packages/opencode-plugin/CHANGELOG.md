# @nomli/opencode-notify

## 0.2.1

### Patch Changes

- d93e030: Wait three seconds before sending a Telegram request from the relay, suppressing notifications for questions and permissions that OpenCode resolves during that interval.
- 3b1bbfa: Add native Ubuntu notification buttons to acknowledge results or snooze them for one hour. Unanswered questions and permission prompts can also be snoozed from the desktop banner.

## 0.2.0

### Minor Changes

- e42511a: Choose one notification channel using desktop presence. Escalate unanswered questions and approvals to Telegram, and use `/notifications` in OpenCode V2 to dismiss a result or schedule a reminder in one hour. Snoozed results survive a service restart.

### Patch Changes

- 3ec8168: Make @opencode-ai/sdk v2 dependency lazy/optional; importing createNotifyPlugin no longer requires the SDK. Add default export condition. Fix Changesets config for publishable package.
