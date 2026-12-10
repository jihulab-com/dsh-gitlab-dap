#!/bin/sh
# Publish a JiHuLab release tag to the GitHub mirror as one snapshot commit by jihulab-com.
# GitHub history holds one commit per release; JiHuLab remains the only development source.
#
# Usage: scripts/publish-github.sh 0.1.4
# Requires: tag v<version> on JiHuLab main, a `github` remote, and GitHub push credentials.
set -eu

version=${1:?usage: scripts/publish-github.sh <version>}
tag="v$version"
name=jihulab-com
email=82637684+jihulab-com@users.noreply.github.com
source_url=https://jihulab.com/gitlab-cn/toolbox/ai-tools/agent-integrations/dsh-gitlab-plugin

# Keep local Git event hooks from pushing extra refs (such as notes) to GitHub.
export GIT_TRACE2_EVENT=0

git fetch --quiet origin "refs/tags/$tag:refs/tags/$tag"
git fetch --quiet github main
commit=$(git rev-parse "$tag^{commit}")
git merge-base --is-ancestor "$commit" origin/main || { echo "$tag is not on origin/main" >&2; exit 1; }
[ "$(git show "$commit:package.json" | node -p 'JSON.parse(require("fs").readFileSync(0)).version')" = "$version" ] ||
  { echo "package.json in $tag is not $version" >&2; exit 1; }
if git ls-remote --exit-code --tags github "refs/tags/$tag" >/dev/null; then
  echo "GitHub already has $tag; released tags are immutable" >&2; exit 1
fi

parent=$(git rev-parse github/main)
tree=$(git rev-parse "$tag^{tree}")
[ "$tree" != "$(git rev-parse "$parent^{tree}")" ] || { echo "GitHub main already has this tree" >&2; exit 1; }

snapshot=$(printf 'dsh-gitlab-dap %s\n\nSnapshot of tag %s (%s) from the JiHuLab source repository:\n%s\n' \
  "$version" "$tag" "$(git rev-parse --short "$commit")" "$source_url" |
  GIT_AUTHOR_NAME=$name GIT_AUTHOR_EMAIL=$email GIT_COMMITTER_NAME=$name GIT_COMMITTER_EMAIL=$email \
  git commit-tree "$tree" -p "$parent")

# Fast-forward only: never force over GitHub main.
git push github "$snapshot:refs/heads/main" "$snapshot:refs/tags/$tag"
echo "Published $tag to GitHub as $(git rev-parse --short "$snapshot"). Create the GitHub Release from the existing tag $tag."
