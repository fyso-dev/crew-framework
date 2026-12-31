- A provider error during a Crew Factory review, plan or scope turn no longer ends the run as `failed`.
  Connection and capacity errors are retried twice; any error that remains pauses the run with the
  provider's message, and `crew resume` or **Reanudar** continues from that stage without repeating the
  checks or using a worker attempt. See [Factory](factory/README.md).
