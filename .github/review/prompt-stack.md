## Also: the whole stack as one change
This is the top of a stack. `review-input/stack.diff` holds everything from main up to here, which is several pull requests on top of each other that land together. Each
has its own review, so look only for what shows when they are together: one part expecting what another no longer gives, something half replaced, the same thing
done twice, data that one part writes and another can't read. For a problem in a file or line that `change.diff` doesn't have, give the line number from `stack.diff`.
