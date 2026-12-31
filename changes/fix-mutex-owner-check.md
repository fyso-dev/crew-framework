- A write to shared operator state that takes more than 5 seconds no longer loses its lock to another process, and a
  waiter no longer removes a lock another one has just acquired. A lock is now taken over only when its holder has
  exited; a live but hung holder keeps it until its process ends. Restart older Crew processes after updating: their
  locks still expire after 5 seconds.
