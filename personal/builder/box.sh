# shellcheck shell=bash disable=SC2034
# Sourced by pipeline.sh and image.sh: what every container of this builder gets, also the one that becomes the image.
box=${FORK_BOX:-t3-fork-nightly}
limits=(--init --label "t3-fork-box=$box" --memory 6g --memory-swap 6g --cpus 4 --cpu-shares 64 --pids-limit 1000 --ulimit fsize=2147483648
  --cap-drop ALL --security-opt no-new-privileges --oom-score-adj 500 --shm-size 512m --log-driver none)
