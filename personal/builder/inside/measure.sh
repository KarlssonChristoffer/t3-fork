#!/bin/sh
# Runs a command and prints wall time, the cgroup's peak (page cache included) and the peak of real process memory.
c=/sys/fs/cgroup; peak=/tmp/anon; echo 0 > $peak
( while :; do
    a=$(awk '$1=="anon"||$1=="shmem"||$1=="slab_unreclaimable"{s+=$2} END{print s}' $c/memory.stat)
    [ "$a" -gt "$(cat $peak)" ] && echo "$a" > $peak; sleep 0.3; done ) & s=$!
t=$(date +%s); "$@"; rc=$?; t=$(( $(date +%s) - t )); kill $s
echo "MEASURE rc=$rc seconds=$t process_peak_mb=$(( $(cat $peak) / 1048576 )) cgroup_peak_mb=$(( $(cat $c/memory.peak) / 1048576 )) oom_kills=$(awk '$1=="oom_kill"{print $2}' $c/memory.events)" >&2
exit $rc
