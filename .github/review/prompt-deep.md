## This time: the deep review before merging
Read the whole change, then follow each part of it into the code that calls it and the code it calls, in `review-tree/`. Check every claim in the pull request's
text against the code. Set `fix_before_merge` only when merging it as it is would be a mistake: each one becomes a comment on its line. The rest is a few
lines in the comment, or left out.
