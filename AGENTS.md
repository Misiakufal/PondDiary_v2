# Pond Diary versioning

For every GitHub issue you implement, increment the semantic version in
`pond_diary/config.yaml` by exactly one patch (for example, `1.0.10` to
`1.0.11`). Keep the major and minor numbers unchanged.

- Never increment the version while waiting for user input.
- Run `git fetch origin main` and calculate the target from the version on
  `origin/main`. Apply the increment once per issue, regardless of how many
  commits you make or how often you resume work. If the branch already has
  the target version, keep it.
- Include the version change in the same pull request as the implementation.
  State both the previous and new versions in the description.
- Before submitting the pull request, fetch again and verify that the branch
  version is exactly one patch ahead of `origin/main`. If the base version
  changed, recalculate the target and update both the file and the description.
