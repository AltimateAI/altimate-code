#!/usr/bin/env bash
# Fail unless the release tag still points at the checked-out commit. Each publishing job in
# release.yml runs this once it is approved, because approval can take days.
#
# Usage: CURRENT_TAG=v1.2.3 script/check-release-tag.sh
set -eu

# Ask origin directly what the tag points to — the event payload and
# the checkout's local tag ref are both stale if the tag was force-moved
# between the push event and this job. An unforced `git fetch` would
# refuse to clobber the local tag, so ls-remote is the authority.
LS=$(git ls-remote origin "refs/tags/$CURRENT_TAG" "refs/tags/$CURRENT_TAG^{}") || {
  echo "::error::Could not query origin for tag $CURRENT_TAG"
  exit 1
}
# Annotated tags list a peeled ^{} line pointing at the commit; prefer it.
TAG_SHA=$(echo "$LS" | grep '\^{}' | cut -f1 | head -1)
[ -z "$TAG_SHA" ] && TAG_SHA=$(echo "$LS" | cut -f1 | head -1)
if [ -z "$TAG_SHA" ]; then
  echo "::error::Tag $CURRENT_TAG no longer exists on origin — refusing to publish"
  exit 1
fi
HEAD_SHA=$(git rev-parse HEAD)
if [ "$TAG_SHA" != "$HEAD_SHA" ]; then
  echo "::error::Tag $CURRENT_TAG points at $TAG_SHA on origin but workflow checked out $HEAD_SHA (tag moved since the push event?)"
  exit 1
fi
echo "$CURRENT_TAG still points at $TAG_SHA"
