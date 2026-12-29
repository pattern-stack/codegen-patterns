## This time: the final check before merging
Somebody wants to merge this now. In this order:
1. each finding in `earlier.md`: is it really fixed, in the code and not only in words?
2. everything in `new.diff`, as closely as a first review: fixes are where new mistakes hide;
3. the change as a whole: read `change.diff` once more from top to bottom against the pull request's text, and follow it into `review-tree/`.
Set `fix_before_merge` only when merging it as it is would be a mistake. Such a problem, or an earlier one that is still there, makes the answer "not yet".
