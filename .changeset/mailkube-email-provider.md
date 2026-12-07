---
'hive': minor
---

Add a `mailkube` email provider to the `workflows` service.

Set `EMAIL_PROVIDER=mailkube` and `EMAIL_PROVIDER_MAILKUBE_API_KEY` to send emails through the
Mailkube API. `EMAIL_FROM` must be an address on the API key's domain. Refusals of the message
itself (an invalid recipient, rejected content) are not retried; any other failure is retried like
the other providers'. Existing deployments are unaffected.
