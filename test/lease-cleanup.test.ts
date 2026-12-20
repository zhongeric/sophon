import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'
import { stopLeaseJobs } from '../src/node/leases.ts'

// Neither command touches a process. The synthetic entries include two matching owners in different
// batches, a disappearing entry, an owner change and a similar account name.
const fixture = `
kill() { printf 'signal %s %s\\n' "$1" "$2"; }
stat() {
  if [[ "$2" == %u ]]; then return 0; fi
  if [[ "$2" == %U ]]; then
    case "$4" in
      /proc/7|/proc/1025) echo job ;;
      /proc/512) echo root ;;
      *) return 1 ;;
    esac
    return
  fi
  [[ "$2" == "%n %U" ]] || return 1
  shift 3
  echo "batch $#" >&3
  for path do
    case "$path" in
      /proc/7|/proc/512|/proc/700|/proc/1025) echo "$path job" ;;
      /proc/32) echo "$path jobs" ;;
      *) echo "$path other" ;;
    esac
  done
}
exec 3>&1
`

test('lease cleanup batches a crowded PID namespace and rechecks each job owner', () => {
  const script = stopLeaseJobs.replace('processes=(/proc/[0-9]*)', 'processes=(/proc/{1..1025})')
  assert.notEqual(script, stopLeaseJobs)
  const result = spawnSync('bash', ['-c', fixture + script], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(result.stdout.trim().split('\n'), [
    'batch 512', 'signal -KILL 7', 'batch 512', 'batch 1', 'signal -KILL 1025',
  ])
})

test('a lease refuses cleanup without process metadata', () => {
  const result = spawnSync('bash', ['-c', 'stat() { return 1; }\nkill() { echo unexpected; }\n' + stopLeaseJobs], { encoding: 'utf8' })
  assert.equal(result.status, 1)
  assert.equal(result.stdout, '')
})
