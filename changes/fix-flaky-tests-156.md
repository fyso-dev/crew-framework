- Creating a ticket worktree no longer returns while the update of its lock is still being written, which could recreate
  `.crew/operator-chat` after the call had ended.
