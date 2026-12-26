import { chmodSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  alreadyReviewedHead,
  checkIndicatesFinishedReview,
  checkIndicatesPausedReview,
  checkIndicatesRateLimit,
  codeRabbitAcknowledgedResume,
  commentIndicatesResumedReview,
  codeRabbitBusyHead,
  codeRabbitConfirmsPaused,
  codeRabbitFinishedHead,
  codeRabbitPauseOwnedByWorkflow,
  codeRabbitReviewsPaused,
  commentIndicatesPausedReview,
  commentIndicatesRateLimit,
  decideFallback,
  earlierReviewedHeads,
  exportCodeRabbitCommentEdits,
  exportReviewThreads,
  fallbackFailureCount,
  fallbackFailureMarker,
  fallbackMarker,
  flattenCheckRuns,
  isCodeRabbitLogin,
  pauseStepDecision,
  reviewedHeadDecision,
  trimReviewThreads,
  withCommandPermissions
} from './coderabbit-limit.mjs'

const script = fileURLToPath(new URL('./coderabbit-limit.mjs', import.meta.url))
const repoRoot = fileURLToPath(new URL('..', import.meta.url))
const canRunWorkflowSteps = process.platform !== 'win32'

describe('CodeRabbit identity', () => {
  it('accepts the CodeRabbit bot logins', () => {
    expect(isCodeRabbitLogin('coderabbitai[bot]')).toBe(true)
    expect(isCodeRabbitLogin('coderabbitai')).toBe(true)
  })

  it('rejects other comment authors', () => {
    expect(isCodeRabbitLogin('lejio')).toBe(false)
    expect(isCodeRabbitLogin('claude[bot]')).toBe(false)
  })
})

describe('commentIndicatesRateLimit', () => {
  it('matches the included-review-limit comment', () => {
    expect(
      commentIndicatesRateLimit(
        '## Review limit reached\n\nYou have used all included reviews for this hour.'
      )
    ).toBe(true)
  })

  it('does not treat a paused, skipped, or finished review as the limit', () => {
    expect(commentIndicatesRateLimit('## Reviews paused\n\nThis branch is under active development.')).toBe(
      false
    )
    expect(commentIndicatesRateLimit('Review skipped')).toBe(false)
    expect(commentIndicatesRateLimit('Review finished')).toBe(false)
  })
})

describe('checkIndicatesRateLimit', () => {
  it('matches the passing CodeRabbit check titled Review rate limited', () => {
    expect(
      checkIndicatesRateLimit({
        name: 'CodeRabbit',
        app: { slug: 'coderabbitai' },
        output: { title: 'Review rate limited' }
      })
    ).toBe(true)
  })

  it('ignores pause, skip, and finished checks', () => {
    expect(
      checkIndicatesRateLimit({ name: 'CodeRabbit', app: { slug: 'coderabbitai' }, title: 'Review paused' })
    ).toBe(false)
    expect(
      checkIndicatesRateLimit({ name: 'CodeRabbit', app: { slug: 'coderabbitai' }, title: 'Review skipped' })
    ).toBe(false)
    expect(
      checkIndicatesRateLimit({ name: 'CodeRabbit', app: { slug: 'coderabbitai' }, title: 'Finished' })
    ).toBe(false)
  })

  it('ignores a matching title from another app', () => {
    expect(
      checkIndicatesRateLimit({
        name: 'CodeRabbit',
        app: { slug: 'other-app' },
        output: { title: 'Review rate limited' }
      })
    ).toBe(false)
  })
})

describe('decideFallback', () => {
  it('starts a review for a CodeRabbit rate-limit comment on a pull request', () => {
    expect(
      decideFallback({
        eventName: 'issue_comment',
        payload: {
          issue: { number: 15, pull_request: {} },
          comment: {
            user: { login: 'coderabbitai[bot]' },
            body: 'Review limit reached'
          }
        }
      })
    ).toMatchObject({ shouldRun: true, prNumber: 15 })
  })

  it('ignores a paused CodeRabbit comment', () => {
    expect(
      decideFallback({
        eventName: 'issue_comment',
        payload: {
          issue: { number: 15, pull_request: {} },
          comment: {
            user: { login: 'coderabbitai[bot]' },
            body: '## Reviews paused'
          }
        }
      }).shouldRun
    ).toBe(false)
  })

  it('ignores a human comment that quotes the limit text', () => {
    expect(
      decideFallback({
        eventName: 'issue_comment',
        payload: {
          issue: { number: 15, pull_request: {} },
          comment: {
            user: { login: 'lejio' },
            body: 'Review limit reached'
          }
        }
      }).shouldRun
    ).toBe(false)
  })

  it('refuses a manual dispatch even when a pull request number is given', () => {
    expect(
      decideFallback({
        eventName: 'workflow_dispatch',
        payload: {
          sender: { login: 'lejio' },
          inputs: { pr_number: '15' }
        }
      })
    ).toMatchObject({
      shouldRun: false,
      reason: 'manual workflow dispatch does not start a Claude review'
    })
  })

  it('starts a review only for the rate-limit check relay dispatch', () => {
    expect(
      decideFallback({
        eventName: 'workflow_dispatch',
        payload: {
          sender: { login: 'github-actions[bot]' },
          inputs: { pr_number: '15' }
        }
      })
    ).toMatchObject({ shouldRun: true, prNumber: 15, reason: 'CodeRabbit rate-limit check relay' })
  })

  it('starts a review when CodeRabbit edits its own rate-limit comment', () => {
    expect(
      decideFallback({
        eventName: 'issue_comment',
        payload: {
          action: 'edited',
          sender: { login: 'coderabbitai[bot]' },
          issue: { number: 15, pull_request: {} },
          comment: {
            user: { login: 'coderabbitai[bot]' },
            body: 'Review limit reached'
          }
        }
      })
    ).toMatchObject({ shouldRun: true, prNumber: 15 })
  })

  it('ignores a human edit of a CodeRabbit rate-limit comment', () => {
    expect(
      decideFallback({
        eventName: 'issue_comment',
        payload: {
          action: 'edited',
          sender: { login: 'lejio' },
          issue: { number: 15, pull_request: {} },
          comment: {
            user: { login: 'coderabbitai[bot]' },
            body: 'Review limit reached'
          }
        }
      }).shouldRun
    ).toBe(false)
  })

  it('ignores a rate-limit comment on a plain issue', () => {
    expect(
      decideFallback({
        eventName: 'issue_comment',
        payload: {
          issue: { number: 9 },
          comment: {
            user: { login: 'coderabbitai[bot]' },
            body: 'Review limit reached'
          }
        }
      }).shouldRun
    ).toBe(false)
  })

  it('rejects a relay dispatch with an invalid pull request number', () => {
    expect(
      decideFallback({
        eventName: 'workflow_dispatch',
        payload: {
          sender: { login: 'github-actions[bot]' },
          inputs: { pr_number: 'nope' }
        }
      }).shouldRun
    ).toBe(false)
  })

  it('relays a Review rate limited check that names a pull request', () => {
    expect(
      decideFallback({
        eventName: 'check_run',
        payload: {
          check_run: {
            name: 'CodeRabbit',
            app: { slug: 'coderabbitai' },
            head_sha: 'abc',
            output: { title: 'Review rate limited' },
            pull_requests: [{ number: 15 }]
          }
        }
      })
    ).toMatchObject({ shouldRun: true, prNumber: 15, headSha: 'abc' })
  })

  it('does not relay a finished CodeRabbit check', () => {
    expect(
      decideFallback({
        eventName: 'check_run',
        payload: {
          check_run: {
            name: 'CodeRabbit',
            app: { slug: 'coderabbitai' },
            head_sha: 'abc',
            output: { title: 'Finished' },
            pull_requests: [{ number: 15 }]
          }
        }
      }).shouldRun
    ).toBe(false)
  })

  it('does not relay a rate-limit check with no pull request', () => {
    expect(
      decideFallback({
        eventName: 'check_run',
        payload: {
          check_run: {
            name: 'CodeRabbit',
            app: { slug: 'coderabbitai' },
            head_sha: 'abc',
            output: { title: 'Review rate limited' },
            pull_requests: []
          }
        }
      }).shouldRun
    ).toBe(false)
  })
})

describe('alreadyReviewedHead', () => {
  it('detects the fallback marker posted by the workflow', () => {
    const sha = 'abc123'
    const baseSha = 'def456'
    expect(
      alreadyReviewedHead(
        [{ user: { login: 'github-actions[bot]' }, body: `done\n${fallbackMarker(sha, baseSha)}` }],
        sha,
        baseSha
      )
    ).toBe(true)
    expect(
      alreadyReviewedHead(
        [{ user: { login: 'github-actions[bot]' }, body: fallbackMarker('other', baseSha) }],
        sha,
        baseSha
      )
    ).toBe(false)
  })

  it('ignores a marker posted by anyone other than the workflow', () => {
    const sha = 'abc123'
    expect(
      alreadyReviewedHead(
        [{ user: { login: 'lejio' }, body: fallbackMarker(sha, 'def456') }],
        sha,
        'def456'
      )
    ).toBe(false)
    expect(
      alreadyReviewedHead(
        [{ user: { login: 'github-actions' }, body: fallbackMarker(sha, 'def456') }],
        sha,
        'def456'
      )
    ).toBe(false)
  })

  it('reads markers from paginated comment pages', () => {
    const sha = 'abc123'
    expect(
      alreadyReviewedHead(
        [[{ user: { login: 'github-actions[bot]' }, body: fallbackMarker(sha, 'def456') }]],
        sha,
        'def456'
      )
    ).toBe(true)
  })

  it('does not treat a head-only marker as a finished review', () => {
    const sha = 'abc123'
    expect(
      alreadyReviewedHead(
        [{ user: { login: 'github-actions[bot]' }, body: `<!-- claude-review-fallback:${sha} -->` }],
        sha,
        'def456'
      )
    ).toBe(false)
  })
})

describe('reviewedHeadDecision', () => {
  it('skips a head that already has the workflow marker', () => {
    const sha = 'abc123'
    expect(
      reviewedHeadDecision({
        sha,
        baseSha: 'def456',
        issueComments: [
          { user: { login: 'github-actions[bot]' }, body: fallbackMarker(sha, 'def456') }
        ]
      })
    ).toMatchObject({ skip: true })
  })

  it('retries a head that has line comments but no finished marker', () => {
    expect(
      reviewedHeadDecision({
        sha: 'reviewed-head',
        baseSha: 'base-head',
        issueComments: []
      })
    ).toMatchObject({ skip: false })
  })

  it('reviews a new head even when an earlier head already has a marker', () => {
    expect(
      reviewedHeadDecision({
        sha: 'new-head',
        baseSha: 'base-head',
        issueComments: [
          {
            user: { login: 'github-actions[bot]' },
            body: fallbackMarker('reviewed-head', 'base-head')
          }
        ]
      })
    ).toMatchObject({ skip: false })
  })

  it('reviews the same head again when the base commit changed', () => {
    expect(
      reviewedHeadDecision({
        sha: 'same-head',
        baseSha: 'new-base',
        issueComments: [
          {
            user: { login: 'github-actions[bot]' },
            body: fallbackMarker('same-head', 'old-base')
          }
        ]
      })
    ).toMatchObject({ skip: false })
  })

  it('does not skip when the base sha is missing', () => {
    expect(
      reviewedHeadDecision({
        sha: 'abc123',
        issueComments: [
          { user: { login: 'github-actions[bot]' }, body: fallbackMarker('abc123', 'def456') }
        ]
      })
    ).toMatchObject({ skip: false })
  })

  it('skips a head that CodeRabbit already finished reviewing', () => {
    expect(
      reviewedHeadDecision({
        sha: 'abc123',
        baseSha: 'def456',
        issueComments: [],
        checks: [
          {
            check_runs: [
              {
                name: 'CodeRabbit',
                head_sha: 'abc123',
                status: 'completed',
                conclusion: 'success',
                app: { slug: 'coderabbitai' },
                output: { title: 'Finished' }
              }
            ]
          }
        ]
      })
    ).toMatchObject({ skip: true, reason: 'CodeRabbit already reviewed abc123' })
  })

  it('skips a head that CodeRabbit is still reviewing', () => {
    expect(
      reviewedHeadDecision({
        sha: 'abc123',
        baseSha: 'def456',
        issueComments: [],
        checks: [
          {
            check_runs: [
              {
                name: 'CodeRabbit',
                head_sha: 'abc123',
                status: 'in_progress',
                app: { slug: 'coderabbitai' }
              }
            ]
          }
        ]
      })
    ).toMatchObject({ skip: true, reason: 'CodeRabbit is still reviewing abc123' })
  })

  it('skips a head after two failed fallback reviews', () => {
    const marker = fallbackFailureMarker('abc123', 'def456')
    expect(
      reviewedHeadDecision({
        sha: 'abc123',
        baseSha: 'def456',
        issueComments: [
          { user: { login: 'github-actions[bot]' }, body: marker },
          { user: { login: 'github-actions[bot]' }, body: marker }
        ]
      })
    ).toMatchObject({ skip: true })
    expect(
      reviewedHeadDecision({
        sha: 'abc123',
        baseSha: 'def456',
        issueComments: [{ user: { login: 'github-actions[bot]' }, body: marker }]
      })
    ).toMatchObject({ skip: false })
    expect(
      fallbackFailureCount(
        [{ user: { login: 'lejio' }, body: marker }],
        'abc123',
        'def456'
      )
    ).toBe(0)
    expect(
      fallbackFailureCount(
        [{ user: { login: 'github-actions' }, body: marker }],
        'abc123',
        'def456'
      )
    ).toBe(0)
  })

  it('retries a head after the recent failure window has passed', () => {
    const marker = fallbackFailureMarker('abc123', 'def456')
    const now = Date.parse('2026-12-24T04:00:00Z')
    expect(
      fallbackFailureCount(
        [
          {
            user: { login: 'github-actions[bot]' },
            body: marker,
            created_at: '2026-12-24T02:59:00Z'
          },
          {
            user: { login: 'github-actions[bot]' },
            body: marker,
            created_at: '2026-12-24T02:58:00Z'
          }
        ],
        'abc123',
        'def456',
        now
      )
    ).toBe(0)
    expect(
      fallbackFailureCount(
        [
          {
            user: { login: 'github-actions[bot]' },
            body: marker,
            created_at: '2026-12-24T03:30:00Z'
          },
          {
            user: { login: 'github-actions[bot]' },
            body: marker,
            created_at: '2026-12-24T03:40:00Z'
          }
        ],
        'abc123',
        'def456',
        now
      )
    ).toBe(2)
  })

  it('still reviews a head when CodeRabbit only reported the review limit', () => {
    expect(
      reviewedHeadDecision({
        sha: 'abc123',
        baseSha: 'def456',
        issueComments: [],
        checks: [
          {
            check_runs: [
              {
                name: 'CodeRabbit',
                head_sha: 'abc123',
                status: 'completed',
                conclusion: 'success',
                app: { slug: 'coderabbitai' },
                output: { title: 'Review rate limited' }
              }
            ]
          }
        ]
      })
    ).toMatchObject({ skip: false })
  })
})

describe('codeRabbitFinishedHead', () => {
  const finishedCheck = {
    name: 'CodeRabbit',
    head_sha: 'abc123',
    status: 'completed',
    conclusion: 'success',
    app: { slug: 'coderabbitai' },
    output: { title: 'Finished' }
  }

  it('detects a finished CodeRabbit check on that head', () => {
    expect(checkIndicatesFinishedReview(finishedCheck, 'abc123')).toBe(true)
    expect(codeRabbitFinishedHead({ checks: [finishedCheck], sha: 'abc123' })).toBe(true)
  })

  it('reads finished checks from paginated check-run pages', () => {
    expect(flattenCheckRuns([{ check_runs: [finishedCheck] }])).toEqual([finishedCheck])
    expect(
      codeRabbitFinishedHead({
        checks: [{ check_runs: [finishedCheck] }],
        sha: 'abc123'
      })
    ).toBe(true)
  })

  it('does not treat a rate-limit, pause, or unfinished check as a finished review', () => {
    expect(
      checkIndicatesFinishedReview(
        { ...finishedCheck, output: { title: 'Review rate limited' } },
        'abc123'
      )
    ).toBe(false)
    expect(
      checkIndicatesFinishedReview({ ...finishedCheck, output: { title: 'Review paused' } }, 'abc123')
    ).toBe(false)
    expect(
      checkIndicatesFinishedReview({ ...finishedCheck, status: 'in_progress', conclusion: null }, 'abc123')
    ).toBe(false)
    expect(checkIndicatesFinishedReview({ ...finishedCheck, head_sha: 'other' }, 'abc123')).toBe(false)
    expect(
      checkIndicatesFinishedReview({ ...finishedCheck, app: { slug: 'other-app' } }, 'abc123')
    ).toBe(false)
  })

  it('detects a CodeRabbit pull request review of that head', () => {
    expect(
      codeRabbitFinishedHead({
        reviews: [
          [
            {
              user: { login: 'coderabbitai[bot]' },
              commit_id: 'abc123',
              state: 'COMMENTED',
              body: 'CodeRabbit review'
            }
          ]
        ],
        sha: 'abc123'
      })
    ).toBe(true)
  })

  it('ignores an empty CodeRabbit review reply on that head', () => {
    expect(
      codeRabbitFinishedHead({
        reviews: [
          [{ user: { login: 'coderabbitai[bot]' }, commit_id: 'abc123', state: 'COMMENTED', body: '' }]
        ],
        sha: 'abc123'
      })
    ).toBe(false)
  })

  it('ignores a CodeRabbit review of a different head', () => {
    expect(
      codeRabbitFinishedHead({
        reviews: [{ user: { login: 'coderabbitai[bot]' }, commit_id: 'older', state: 'COMMENTED' }],
        sha: 'abc123'
      })
    ).toBe(false)
  })
})

describe('trimReviewThreads', () => {
  it('keeps the fields a retry needs from paginated comments', () => {
    expect(
      trimReviewThreads([
        [
          {
            id: 7,
            in_reply_to_id: null,
            user: { login: 'github-actions[bot]' },
            path: 'scripts/coderabbit-limit.mjs',
            line: 12,
            original_commit_id: 'abc',
            body: 'finding'
          }
        ]
      ])
    ).toEqual([
      {
        id: 7,
        in_reply_to_id: null,
        user: 'github-actions[bot]',
        path: 'scripts/coderabbit-limit.mjs',
        line: 12,
        original_commit_id: 'abc',
        isResolved: false,
        body: 'finding'
      }
    ])
  })
})

describe('exportReviewThreads', () => {
  it('keeps resolution state from GraphQL review threads', () => {
    expect(
      exportReviewThreads([
        {
          data: {
            repository: {
              pullRequest: {
                reviewThreads: {
                  nodes: [
                    {
                      isResolved: true,
                      path: 'scripts/coderabbit-limit.mjs',
                      comments: {
                        nodes: [
                          {
                            databaseId: 9,
                            body: 'resolved finding',
                            path: 'scripts/coderabbit-limit.mjs',
                            line: 12,
                            originalCommit: { oid: 'abc' },
                            author: { login: 'github-actions[bot]' },
                            replyTo: null
                          }
                        ]
                      }
                    },
                    {
                      isResolved: false,
                      path: '.github/workflows/claude-review-fallback.yml',
                      comments: {
                        nodes: [
                          {
                            databaseId: 10,
                            body: 'open finding',
                            path: '.github/workflows/claude-review-fallback.yml',
                            originalLine: 20,
                            originalCommit: { oid: 'abc' },
                            author: { login: 'github-actions[bot]' },
                            replyTo: { databaseId: 9 }
                          }
                        ]
                      }
                    }
                  ]
                }
              }
            }
          }
        }
      ])
    ).toEqual([
      {
        id: 9,
        in_reply_to_id: null,
        user: 'github-actions[bot]',
        path: 'scripts/coderabbit-limit.mjs',
        line: 12,
        original_commit_id: 'abc',
        isResolved: true,
        body: 'resolved finding'
      },
      {
        id: 10,
        in_reply_to_id: 9,
        user: 'github-actions[bot]',
        path: '.github/workflows/claude-review-fallback.yml',
        line: 20,
        original_commit_id: 'abc',
        isResolved: false,
        body: 'open finding'
      }
    ])
  })
})

function runScript(args, env, scriptPath = script) {
  const dir = mkdtempSync(join(tmpdir(), 'coderabbit-limit-'))
  const output = join(dir, 'output')
  writeFileSync(output, '')
  const result = spawnSync(process.execPath, [scriptPath, ...args], {
    encoding: 'utf8',
    env: { ...process.env, GITHUB_OUTPUT: output, ...env }
  })
  return { result, output: readFileSync(output, 'utf8') }
}

describe('coderabbit-limit CLI', () => {
  it('writes the workflow outputs for a rate-limit comment', () => {
    const dir = mkdtempSync(join(tmpdir(), 'coderabbit-event-'))
    const eventPath = join(dir, 'event.json')
    writeFileSync(
      eventPath,
      JSON.stringify({
        issue: { number: 15, pull_request: {} },
        comment: { user: { login: 'coderabbitai[bot]' }, body: 'Review limit reached' }
      })
    )
    const { result, output } = runScript([], {
      GITHUB_EVENT_NAME: 'issue_comment',
      GITHUB_EVENT_PATH: eventPath
    })
    expect(result.status).toBe(0)
    expect(output).toContain('should_run=true')
    expect(output).toContain('pr_number=15')
  })

  it('writes skip=false when a head has comments but no finished marker', () => {
    const dir = mkdtempSync(join(tmpdir(), 'coderabbit-dedup-'))
    const issues = join(dir, 'issues.json')
    const reviews = join(dir, 'reviews.json')
    const threads = join(dir, 'threads.json')
    writeFileSync(issues, '[[]]')
    writeFileSync(
      reviews,
      JSON.stringify([
        [{ user: { login: 'github-actions[bot]' }, original_commit_id: 'abc', body: 'finding' }]
      ])
    )
    const { result, output } = runScript(['--dedup'], {
      ISSUE_COMMENTS_PATH: issues,
      REVIEW_COMMENTS_PATH: reviews,
      REVIEW_THREADS_PATH: threads,
      HEAD_SHA: 'abc',
      BASE_SHA: 'base'
    })
    expect(result.status).toBe(0)
    expect(output).toContain('skip=false')
    expect(JSON.parse(readFileSync(threads, 'utf8'))).toEqual([
      {
        id: null,
        in_reply_to_id: null,
        user: 'github-actions[bot]',
        path: '',
        line: null,
        original_commit_id: 'abc',
        isResolved: false,
        body: 'finding'
      }
    ])
  })

  it('exports GraphQL review threads with resolution state', () => {
    const dir = mkdtempSync(join(tmpdir(), 'coderabbit-dedup-graphql-'))
    const issues = join(dir, 'issues.json')
    const graphql = join(dir, 'graphql.json')
    const threads = join(dir, 'threads.json')
    writeFileSync(issues, '[[]]')
    writeFileSync(
      graphql,
      JSON.stringify([
        {
          data: {
            repository: {
              pullRequest: {
                reviewThreads: {
                  nodes: [
                    {
                      isResolved: true,
                      path: 'scripts/coderabbit-limit.mjs',
                      comments: {
                        nodes: [
                          {
                            databaseId: 4,
                            body: 'resolved',
                            path: 'scripts/coderabbit-limit.mjs',
                            line: 8,
                            originalCommit: { oid: 'abc' },
                            author: { login: 'github-actions[bot]' }
                          }
                        ]
                      }
                    }
                  ]
                }
              }
            }
          }
        }
      ])
    )
    const { result, output } = runScript(['--dedup'], {
      ISSUE_COMMENTS_PATH: issues,
      REVIEW_THREAD_GRAPHQL_PATH: graphql,
      REVIEW_THREADS_PATH: threads,
      HEAD_SHA: 'abc',
      BASE_SHA: 'base'
    })
    expect(result.status).toBe(0)
    expect(output).toContain('skip=false')
    expect(JSON.parse(readFileSync(threads, 'utf8'))).toEqual([
      {
        id: 4,
        in_reply_to_id: null,
        user: 'github-actions[bot]',
        path: 'scripts/coderabbit-limit.mjs',
        line: 8,
        original_commit_id: 'abc',
        isResolved: true,
        body: 'resolved'
      }
    ])
  })

  it('writes skip=true when the finished marker is already on the head', () => {
    const dir = mkdtempSync(join(tmpdir(), 'coderabbit-dedup-done-'))
    const issues = join(dir, 'issues.json')
    const reviews = join(dir, 'reviews.json')
    writeFileSync(
      issues,
      JSON.stringify([
        [{ user: { login: 'github-actions[bot]' }, body: fallbackMarker('abc', 'base') }]
      ])
    )
    writeFileSync(reviews, '[[]]')
    const { result, output } = runScript(['--dedup'], {
      ISSUE_COMMENTS_PATH: issues,
      REVIEW_COMMENTS_PATH: reviews,
      HEAD_SHA: 'abc',
      BASE_SHA: 'base'
    })
    expect(result.status).toBe(0)
    expect(output).toContain('skip=true')
  })

  it('writes skip=true when CodeRabbit already finished that head', () => {
    const dir = mkdtempSync(join(tmpdir(), 'coderabbit-dedup-finished-'))
    const issues = join(dir, 'issues.json')
    const reviews = join(dir, 'reviews.json')
    const checks = join(dir, 'checks.json')
    const pullReviews = join(dir, 'pull-reviews.json')
    writeFileSync(issues, '[[]]')
    writeFileSync(reviews, '[[]]')
    writeFileSync(
      checks,
      JSON.stringify([
        {
          check_runs: [
            {
              name: 'CodeRabbit',
              head_sha: 'abc',
              status: 'completed',
              conclusion: 'success',
              app: { slug: 'coderabbitai' },
              output: { title: 'Finished' }
            }
          ]
        }
      ])
    )
    writeFileSync(pullReviews, '[[]]')
    const { result, output } = runScript(['--dedup'], {
      ISSUE_COMMENTS_PATH: issues,
      REVIEW_COMMENTS_PATH: reviews,
      CHECK_RUNS_PATH: checks,
      PULL_REVIEWS_PATH: pullReviews,
      HEAD_SHA: 'abc',
      BASE_SHA: 'base'
    })
    expect(result.status).toBe(0)
    expect(output).toContain('skip=true')
  })

  it('does not skip the same head after the base commit changes', () => {
    const dir = mkdtempSync(join(tmpdir(), 'coderabbit-dedup-base-'))
    const issues = join(dir, 'issues.json')
    const reviews = join(dir, 'reviews.json')
    writeFileSync(
      issues,
      JSON.stringify([
        [{ user: { login: 'github-actions[bot]' }, body: fallbackMarker('abc', 'old-base') }]
      ])
    )
    writeFileSync(reviews, '[[]]')
    const { result, output } = runScript(['--dedup'], {
      ISSUE_COMMENTS_PATH: issues,
      REVIEW_COMMENTS_PATH: reviews,
      HEAD_SHA: 'abc',
      BASE_SHA: 'new-base'
    })
    expect(result.status).toBe(0)
    expect(output).toContain('skip=false')
  })

  it('exits 0 from --paused only when CodeRabbit shows the review as paused', () => {
    const dir = mkdtempSync(join(tmpdir(), 'coderabbit-paused-'))
    const checks = join(dir, 'checks.json')
    const comments = join(dir, 'comments.json')
    writeFileSync(
      checks,
      JSON.stringify([
        {
          check_runs: [
            {
              name: 'CodeRabbit',
              app: { slug: 'coderabbitai' },
              output: { title: 'Review paused' }
            }
          ]
        }
      ])
    )
    writeFileSync(comments, '[[]]')
    const paused = runScript(['--paused'], {
      CHECK_RUNS_PATH: checks,
      ISSUE_COMMENTS_PATH: comments
    })
    expect(paused.result.status).toBe(0)
    expect(paused.output).toContain('paused=true')

    writeFileSync(
      checks,
      JSON.stringify([
        {
          check_runs: [
            {
              name: 'CodeRabbit',
              app: { slug: 'coderabbitai' },
              output: { title: 'Review rate limited' }
            }
          ]
        }
      ])
    )
    const open = runScript(['--paused'], {
      CHECK_RUNS_PATH: checks,
      ISSUE_COMMENTS_PATH: comments
    })
    expect(open.result.status).toBe(1)
    expect(open.output).toContain('paused=false')
  })

  it('exits 0 from --confirmed-paused only when CodeRabbit confirms the pause', () => {
    const dir = mkdtempSync(join(tmpdir(), 'coderabbit-confirmed-'))
    const checks = join(dir, 'checks.json')
    const comments = join(dir, 'comments.json')
    writeFileSync(
      checks,
      JSON.stringify([
        {
          check_runs: [
            {
              name: 'CodeRabbit',
              app: { slug: 'coderabbitai' },
              output: { title: 'Review paused' }
            }
          ]
        }
      ])
    )
    writeFileSync(comments, '[[]]')
    const confirmed = runScript(['--confirmed-paused'], {
      CHECK_RUNS_PATH: checks,
      ISSUE_COMMENTS_PATH: comments
    })
    expect(confirmed.result.status).toBe(0)

    writeFileSync(
      comments,
      JSON.stringify([
        [{ user: { login: 'github-actions[bot]' }, body: '@coderabbitai pause' }]
      ])
    )
    writeFileSync(checks, '[[]]')
    const requested = runScript(['--confirmed-paused'], {
      CHECK_RUNS_PATH: checks,
      ISSUE_COMMENTS_PATH: comments
    })
    expect(requested.result.status).toBe(1)
  })

  it('exits 0 from --busy only when CodeRabbit finished or is reviewing the head', () => {
    const dir = mkdtempSync(join(tmpdir(), 'coderabbit-busy-'))
    const checks = join(dir, 'checks.json')
    const reviews = join(dir, 'reviews.json')
    writeFileSync(
      checks,
      JSON.stringify([
        {
          check_runs: [
            {
              name: 'CodeRabbit',
              app: { slug: 'coderabbitai' },
              head_sha: 'abc',
              status: 'in_progress'
            }
          ]
        }
      ])
    )
    writeFileSync(reviews, '[[]]')
    const busy = runScript(['--busy'], {
      CHECK_RUNS_PATH: checks,
      PULL_REVIEWS_PATH: reviews,
      HEAD_SHA: 'abc'
    })
    expect(busy.result.status).toBe(0)
    expect(busy.output).toContain('skip=true')

    writeFileSync(
      checks,
      JSON.stringify([
        {
          check_runs: [
            {
              name: 'CodeRabbit',
              app: { slug: 'coderabbitai' },
              head_sha: 'abc',
              status: 'completed',
              output: { title: 'Review rate limited' }
            }
          ]
        }
      ])
    )
    const idle = runScript(['--busy'], {
      CHECK_RUNS_PATH: checks,
      PULL_REVIEWS_PATH: reviews,
      HEAD_SHA: 'abc'
    })
    expect(idle.result.status).toBe(0)
    expect(idle.output).toContain('skip=false')
  })

  it('exits 0 from --resume-acknowledged only after CodeRabbit answers the resume', () => {
    const dir = mkdtempSync(join(tmpdir(), 'coderabbit-resume-'))
    const checks = join(dir, 'checks.json')
    const comments = join(dir, 'comments.json')
    writeFileSync(checks, '[[]]')
    writeFileSync(
      comments,
      JSON.stringify([
        [
          {
            id: 1,
            created_at: '2026-12-24T02:00:00Z',
            user: { login: 'github-actions[bot]' },
            body: '@coderabbitai resume'
          }
        ]
      ])
    )
    const waiting = runScript(['--resume-acknowledged'], {
      CHECK_RUNS_PATH: checks,
      ISSUE_COMMENTS_PATH: comments
    })
    expect(waiting.result.status).toBe(1)

    writeFileSync(
      checks,
      JSON.stringify([
        {
          check_runs: [
            {
              id: 2,
              name: 'CodeRabbit',
              app: { slug: 'coderabbitai' },
              completed_at: '2026-12-24T02:01:00Z',
              output: { title: 'Review rate limited' }
            }
          ]
        }
      ])
    )
    const acknowledged = runScript(['--resume-acknowledged'], {
      CHECK_RUNS_PATH: checks,
      ISSUE_COMMENTS_PATH: comments
    })
    expect(acknowledged.result.status).toBe(0)
  })

  it('exits 0 from --owned-pause only when this workflow posted the pause', () => {
    const dir = mkdtempSync(join(tmpdir(), 'coderabbit-owned-'))
    const comments = join(dir, 'comments.json')
    const pauseFrom = (login, permission) =>
      JSON.stringify([
        [
          {
            created_at: '2026-12-24T02:00:00Z',
            user: { login },
            permission,
            body: '@coderabbitai pause'
          }
        ]
      ])
    writeFileSync(comments, pauseFrom('github-actions[bot]', 'none'))
    const owned = runScript(['--owned-pause'], { ISSUE_COMMENTS_PATH: comments })
    expect(owned.result.status).toBe(0)
    expect(owned.output).toContain('owned=true')

    writeFileSync(comments, pauseFrom('lejio', 'admin'))
    const notOwned = runScript(['--owned-pause'], { ISSUE_COMMENTS_PATH: comments })
    expect(notOwned.result.status).toBe(1)
    expect(notOwned.output).toContain('owned=false')
  })

  it('treats a ticked Resume reviews box as ending an earlier pause for ownership', () => {
    const dir = mkdtempSync(join(tmpdir(), 'coderabbit-owned-edits-'))
    const comments = join(dir, 'comments.json')
    const edits = join(dir, 'edits.json')
    writeFileSync(
      comments,
      JSON.stringify([
        [
          {
            id: 1,
            created_at: '2026-12-24T01:00:00Z',
            user: { login: 'github-actions[bot]' },
            body: '@coderabbitai pause'
          },
          {
            id: 2,
            created_at: '2026-12-24T01:05:00Z',
            user: { login: 'lejio' },
            permission: 'admin',
            body: '@coderabbitai pause'
          },
          {
            id: 3,
            created_at: '2026-12-24T01:20:00Z',
            user: { login: 'github-actions[bot]' },
            body: '@coderabbitai pause'
          }
        ]
      ])
    )
    writeFileSync(
      edits,
      JSON.stringify([
        {
          data: {
            repository: {
              pullRequest: {
                comments: {
                  nodes: [
                    {
                      author: { login: 'coderabbitai[bot]' },
                      userContentEdits: {
                        nodes: [
                          {
                            editedAt: '2026-12-24T01:10:00Z',
                            diff: '## Reviews paused\n- [x] <!-- {"checkboxId":"resume"} --> Resume reviews'
                          }
                        ]
                      }
                    }
                  ]
                }
              }
            }
          }
        }
      ])
    )
    const withoutEdits = runScript(['--owned-pause'], { ISSUE_COMMENTS_PATH: comments })
    expect(withoutEdits.result.status).toBe(1)
    expect(withoutEdits.output).toContain('owned=false')
    const withEdits = runScript(['--owned-pause'], {
      ISSUE_COMMENTS_PATH: comments,
      COMMENT_EDIT_GRAPHQL_PATH: edits
    })
    expect(withEdits.result.status).toBe(0)
    expect(withEdits.output).toContain('owned=true')
  })

  it('reads a ticked Resume reviews box from COMMENT_EDIT_GRAPHQL_PATH', () => {
    const dir = mkdtempSync(join(tmpdir(), 'coderabbit-paused-edits-'))
    const checks = join(dir, 'checks.json')
    const comments = join(dir, 'comments.json')
    const edits = join(dir, 'edits.json')
    writeFileSync(
      checks,
      JSON.stringify([
        {
          check_runs: [
            {
              id: 1,
              name: 'CodeRabbit',
              app: { slug: 'coderabbitai' },
              completed_at: '2026-12-24T01:00:00Z',
              output: { title: 'Review paused' }
            }
          ]
        }
      ])
    )
    writeFileSync(comments, '[[]]')
    writeFileSync(
      edits,
      JSON.stringify([
        {
          data: {
            repository: {
              pullRequest: {
                comments: {
                  nodes: [
                    {
                      author: { login: 'coderabbitai[bot]' },
                      userContentEdits: {
                        nodes: [
                          {
                            editedAt: '2026-12-24T01:30:00Z',
                            diff: '## Reviews paused\n- [x] <!-- {"checkboxId":"resume"} --> Resume reviews'
                          }
                        ]
                      }
                    }
                  ]
                }
              }
            }
          }
        }
      ])
    )
    const paused = runScript(['--paused'], {
      CHECK_RUNS_PATH: checks,
      ISSUE_COMMENTS_PATH: comments
    })
    expect(paused.result.status).toBe(0)
    const resumed = runScript(['--paused'], {
      CHECK_RUNS_PATH: checks,
      ISSUE_COMMENTS_PATH: comments,
      COMMENT_EDIT_GRAPHQL_PATH: edits
    })
    expect(resumed.result.status).toBe(1)
    expect(resumed.output).toContain('paused=false')
  })

  it('decides whether to post a pause and resume from the current pause state', () => {
    const confirmed = runScript(['--pause-decision'], {
      PAUSED: 'true',
      CONFIRMED: 'true',
      OWNED: 'true'
    })
    expect(confirmed.output).toContain('post=false')
    expect(confirmed.output).toContain('resume=true')
    const foreign = runScript(['--pause-decision'], {
      PAUSED: 'true',
      CONFIRMED: 'false',
      OWNED: 'false'
    })
    expect(foreign.output).toContain('post=true')
    expect(foreign.output).toContain('resume=false')
  })

  it('acknowledges a resume from a newer CodeRabbit comment', () => {
    const dir = mkdtempSync(join(tmpdir(), 'coderabbit-resume-comment-'))
    const checks = join(dir, 'checks.json')
    const comments = join(dir, 'comments.json')
    writeFileSync(checks, '[[]]')
    writeFileSync(
      comments,
      JSON.stringify([
        [
          {
            id: 1,
            created_at: '2026-12-24T02:00:00Z',
            user: { login: 'github-actions[bot]' },
            body: '@coderabbitai resume'
          },
          {
            id: 2,
            updated_at: '2026-12-24T02:01:00Z',
            user: { login: 'coderabbitai[bot]' },
            body: '<!-- summarize by coderabbit -->\n## Walkthrough'
          }
        ]
      ])
    )
    const acknowledged = runScript(['--resume-acknowledged'], {
      CHECK_RUNS_PATH: checks,
      ISSUE_COMMENTS_PATH: comments
    })
    expect(acknowledged.result.status).toBe(0)
  })

  it('rejects an unknown option instead of treating the event as a review signal', () => {
    const dir = mkdtempSync(join(tmpdir(), 'coderabbit-unknown-'))
    const eventPath = join(dir, 'event.json')
    writeFileSync(
      eventPath,
      JSON.stringify({
        issue: { number: 15, pull_request: {} },
        comment: { user: { login: 'coderabbitai[bot]' }, body: 'Review limit reached' }
      })
    )
    const { result } = runScript(['--confirmed-pause'], {
      GITHUB_EVENT_NAME: 'issue_comment',
      GITHUB_EVENT_PATH: eventPath
    })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('Unknown option --confirmed-pause')
  })

  it('runs the CLI when the script path contains a space', () => {
    const dir = mkdtempSync(join(tmpdir(), 'coderabbit limit '))
    const copy = join(dir, 'coderabbit-limit.mjs')
    writeFileSync(copy, readFileSync(script))
    const eventPath = join(dir, 'event.json')
    writeFileSync(
      eventPath,
      JSON.stringify({
        issue: { number: 15, pull_request: {} },
        comment: { user: { login: 'coderabbitai[bot]' }, body: 'Review limit reached' }
      })
    )
    const { result, output } = runScript(
      [],
      {
        GITHUB_EVENT_NAME: 'issue_comment',
        GITHUB_EVENT_PATH: eventPath
      },
      copy
    )
    expect(result.status).toBe(0)
    expect(output).toContain('should_run=true')
    expect(output).toContain('pr_number=15')
  })

  it('runs the CLI when the script path is a symlink', () => {
    if (process.platform === 'win32') return
    const dir = mkdtempSync(join(tmpdir(), 'coderabbit-limit-link-'))
    const copy = join(dir, 'coderabbit-limit.mjs')
    const link = join(dir, 'coderabbit-limit-link.mjs')
    writeFileSync(copy, readFileSync(script))
    symlinkSync(copy, link)
    const eventPath = join(dir, 'event.json')
    writeFileSync(
      eventPath,
      JSON.stringify({
        issue: { number: 15, pull_request: {} },
        comment: { user: { login: 'coderabbitai[bot]' }, body: 'Review limit reached' }
      })
    )
    const { result, output } = runScript(
      [],
      {
        GITHUB_EVENT_NAME: 'issue_comment',
        GITHUB_EVENT_PATH: eventPath
      },
      link
    )
    expect(result.status).toBe(0)
    expect(output).toContain('should_run=true')
    expect(output).toContain('pr_number=15')
  })
})

describe('fallback review diff', () => {
  it('pins the review to the captured merge base and head', () => {
    const workflow = readFileSync(
      fileURLToPath(new URL('../.github/workflows/claude-review-fallback.yml', import.meta.url)),
      'utf8'
    )
    expect(workflow).toContain('diff "$BASE_SHA" "$HEAD_SHA" > "$out/pr.diff"')
    expect(workflow).not.toContain('git diff origin/${{ steps.pr.outputs.base_ref }}')
  })

  it('loads CodeRabbit checks and reviews before deciding to run Claude', () => {
    const workflow = readFileSync(
      fileURLToPath(new URL('../.github/workflows/claude-review-fallback.yml', import.meta.url)),
      'utf8'
    )
    expect(workflow).toContain('commits/${HEAD_SHA}/check-runs?filter=all')
    expect(workflow).toContain('pulls/${PR_NUMBER}/reviews')
    expect(workflow).toContain('CHECK_RUNS_PATH=/tmp/check-runs.json')
    expect(workflow).toContain('PULL_REVIEWS_PATH=/tmp/pull-reviews.json')
  })

  it('refuses a manual dispatch and pauses CodeRabbit around the Claude review', () => {
    const workflow = readFileSync(
      fileURLToPath(new URL('../.github/workflows/claude-review-fallback.yml', import.meta.url)),
      'utf8'
    )
    expect(workflow).toContain('A manual dispatch does not start a review')
    expect(workflow).toContain("-f body='@coderabbitai pause'")
    expect(workflow).toContain("-f body='@coderabbitai resume'")
    expect(workflow).toContain("always() && steps.pause.outputs.resume == 'true'")
    expect(workflow).toContain('node scripts/coderabbit-limit.mjs --owned-pause')
    expect(workflow).toContain(
      'COMMENT_EDIT_GRAPHQL_PATH=/tmp/pause-comment-edits.json node scripts/coderabbit-limit.mjs --owned-pause'
    )
    expect(workflow).toContain('node scripts/coderabbit-limit.mjs --pause-decision')
    expect(workflow).toContain('steps.review.outcome != \'success\' || steps.execution.outcome != \'success\'')
    expect(workflow).toContain('Could not read the current head of pull request')
    expect(workflow).toContain('Could not ask CodeRabbit to review')
    expect(workflow).toContain('this workflow does not resume')
    expect(workflow).toContain('CodeRabbit may still be paused on this pull request')
    expect(workflow).toContain("-f body='@coderabbitai review'")
    expect(workflow).toContain('Could not post the resume command')
    expect(workflow).toContain('node scripts/coderabbit-limit.mjs --paused')
    expect(workflow).toContain('node scripts/coderabbit-limit.mjs --confirmed-paused')
    expect(workflow).toContain('node scripts/coderabbit-limit.mjs --busy')
    expect(workflow.indexOf('Skip if CodeRabbit is still reviewing this head')).toBeGreaterThan(
      workflow.indexOf('Pause CodeRabbit for the Claude review')
    )
    expect(workflow).toContain('steps.busy.outputs.skip != \'true\'')
    expect(workflow).toContain('--model claude-opus-5-6 --effort max')
    expect(workflow).toContain('--disallowedTools "Agent,Bash,')
    expect(workflow).not.toContain('Bash(git')
    expect(workflow).not.toContain('Bash(gh')
    expect(workflow).toContain('check-runs?filter=all')
    expect(workflow).toContain('Claude does not review while CodeRabbit can still review')
    expect(workflow).toContain('claude-review-fallback-failed:')
    expect(workflow).toContain('COMMENT_EDIT_GRAPHQL_PATH=')
    expect(workflow).toContain('userContentEdits')
    expect(workflow.lastIndexOf('echo "resume=${resume}" >> "$GITHUB_OUTPUT"')).toBeLessThan(
      workflow.indexOf(
        "gh api \"repos/${GITHUB_REPOSITORY}/issues/${PR_NUMBER}/comments\" -f body='@coderabbitai pause'"
      )
    )
    expect(workflow).toContain('mv "${dest}.attempt" "$dest"')
    expect(workflow).toContain('|| return 1')
    expect(workflow).toContain('CodeRabbit resumed pull request')
    expect(workflow).not.toContain('Reviewing anyway')
    const saveHelper = workflow.indexOf('cp scripts/coderabbit-limit.mjs "$RUNNER_TEMP/coderabbit-limit.mjs"')
    const reviewCheckout = workflow.indexOf('ref: ${{ steps.pr.outputs.head_sha }}')
    expect(saveHelper).toBeGreaterThan(-1)
    expect(reviewCheckout).toBeGreaterThan(saveHelper)
    expect(workflow).toContain('node "$RUNNER_TEMP/coderabbit-limit.mjs" --resume-acknowledged')
    expect(workflow).not.toContain(
      'ISSUE_COMMENTS_PATH=/tmp/resume-comments.json node scripts/coderabbit-limit.mjs --paused'
    )
    expect(workflow).not.toContain(
      'ISSUE_COMMENTS_PATH=/tmp/resume-comments.json node "$RUNNER_TEMP/coderabbit-limit.mjs" --paused'
    )
  })
})

function workflowStepScript(stepName) {
  const workflow = readFileSync(
    fileURLToPath(new URL('../.github/workflows/claude-review-fallback.yml', import.meta.url)),
    'utf8'
  )
  const marker = `      - name: ${stepName}\n`
  const start = workflow.indexOf(marker)
  const runAt = workflow.indexOf('        run: |\n', start)
  const body = workflow.slice(runAt + '        run: |\n'.length)
  const next = body.search(/\n      - name:/)
  const block = next === -1 ? body : body.slice(0, next)
  return block
    .split('\n')
    .map((line) => (line.startsWith('          ') ? line.slice(10) : line))
    .join('\n')
    .replaceAll('${{ steps.pause.outcome }}', 'success')
    // A CI runner has /tmp to itself, but test runs on one computer share it.
    // Without this, two runs at once read each other's CodeRabbit replies.
    .replaceAll('/tmp/', '"$STEP_TMP"/')
}

function runWorkflowStep(stepName, comments, options = {}) {
  // The space shows that no step breaks when the temporary folder has one in its path.
  const dir = mkdtempSync(join(tmpdir(), 'coderabbit workflow step-'))
  const bin = join(dir, 'bin')
  const runnerTemp = join(dir, 'runner')
  const log = join(dir, 'gh.log')
  const commentsPath = join(dir, 'comments.json')
  const lostPath = join(dir, 'lost-response')
  const outputPath = join(dir, 'github-output')
  mkdirSync(bin, { recursive: true })
  mkdirSync(runnerTemp, { recursive: true })
  writeFileSync(join(runnerTemp, 'coderabbit-limit.mjs'), readFileSync(script))
  writeFileSync(commentsPath, JSON.stringify([comments]))
  writeFileSync(log, '')
  writeFileSync(outputPath, '')
  writeFileSync(join(bin, 'sleep'), '#!/usr/bin/env bash\nexit 0\n')
  writeFileSync(
    join(bin, 'gh'),
    `#!/usr/bin/env bash
set -euo pipefail
args="$*"
if [[ "$args" == *"/comments"* && "$args" == *"-f body="* ]]; then
  printf '%s\\n' "$args" >> "$GH_LOG"
  node -e '
    const fs = require("node:fs")
    const path = process.argv[1]
    const body = process.argv[2]
    const pages = JSON.parse(fs.readFileSync(path, "utf8"))
    const comments = pages.flat()
    const nextId = comments.reduce((max, comment) => Math.max(max, Number(comment.id || 0)), 0) + 1
    comments.push({
      id: nextId,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      user: { login: "github-actions[bot]" },
      author_association: "NONE",
      body
    })
    if (process.env.GH_SILENT !== "1" && body === "@coderabbitai pause") {
      comments.push({
        id: nextId + 1,
        created_at: new Date(Date.now() + 1000).toISOString(),
        updated_at: new Date(Date.now() + 1000).toISOString(),
        user: { login: "coderabbitai[bot]" },
        body: "Reviews paused."
      })
    }
    if (process.env.GH_SILENT !== "1" && body === "@coderabbitai resume") {
      comments.push({
        id: nextId + 1,
        created_at: new Date(Date.now() + 1000).toISOString(),
        updated_at: new Date(Date.now() + 1000).toISOString(),
        user: { login: "coderabbitai[bot]" },
        body: "Reviews have resumed."
      })
    }
    fs.writeFileSync(path, JSON.stringify([comments]))
  ' "$GH_COMMENTS" "\${args#*-f body=}"
  printf '{}\\n'
  if [[ "\${GH_LOSE_RESPONSE:-}" == 1 && ! -f "\${GH_LOST}" ]]; then
    : > "\${GH_LOST}"
    exit 1
  fi
  exit 0
fi
if [[ "$args" == *"/collaborators/"* ]]; then
  if [[ -n "\${GH_PERMISSION:-}" ]]; then printf '%s\\n' "$GH_PERMISSION"; exit 0; fi
  echo "gh: Server Error (HTTP 500)" >&2
  exit 1
fi
if [[ "$args" == *"/events"* ]]; then
  if [[ -z "\${GH_EVENTS:-}" ]]; then exit 1; fi
  printf '%s\\n' "$GH_EVENTS"
  exit 0
fi
if [[ "$args" == *"check-runs"* ]]; then
  printf '%s\\n' '[[]]'
  exit 0
fi
if [[ "$args" == *"graphql"* ]]; then
  printf '%s\\n' '[{"data":{"repository":{"pullRequest":{"comments":{"nodes":[]}}}}}]'
  exit 0
fi
if [[ "$args" == *"/pulls/"* ]]; then
  printf '%s\\n' "\${GH_HEAD_SHA:-abc123}"
  exit 0
fi
if [[ "$args" == *"/comments"* ]]; then
  cat "$GH_COMMENTS"
  exit 0
fi
echo "unexpected gh $args" >&2
exit 1
`
  )
  chmodSync(join(bin, 'sleep'), 0o755)
  chmodSync(join(bin, 'gh'), 0o755)
  const stepTmp = join(dir, 'tmp')
  mkdirSync(stepTmp)
  const result = spawnSync('bash', ['-c', workflowStepScript(stepName)], {
    encoding: 'utf8',
    cwd: options.cwd ?? repoRoot,
    env: {
      ...process.env,
      PATH: `${bin}${delimiter}${process.env.PATH}`,
      GH_PERMISSION: options.permission ?? 'write',
      GH_LOG: log,
      GH_COMMENTS: commentsPath,
      GH_LOSE_RESPONSE: options.loseResponse ? '1' : '',
      GH_SILENT: options.silent ? '1' : '',
      GH_HEAD_SHA: options.headSha ?? 'abc123',
      GH_LOST: lostPath,
      RUNNER_TEMP: runnerTemp,
      STEP_TMP: stepTmp,
      GITHUB_OUTPUT: outputPath,
      PR_NUMBER: '1',
      HEAD_SHA: 'abc123',
      BASE_SHA: 'def456',
      GITHUB_REPOSITORY: 'example/workflow-step-test',
      GITHUB_REPOSITORY_OWNER: 'example',
      GITHUB_SERVER_URL: 'https://github.com',
      GITHUB_RUN_ID: '1',
      ...options.env
    }
  })
  return {
    result,
    log: readFileSync(log, 'utf8'),
    output: `${result.stdout}${result.stderr}`,
    githubOutput: readFileSync(outputPath, 'utf8'),
    comments: JSON.parse(readFileSync(commentsPath, 'utf8')).flat()
  }
}

const workflowPause = {
  id: 1,
  created_at: '2026-12-24T06:00:00Z',
  user: { login: 'github-actions[bot]' },
  author_association: 'NONE',
  body: '@coderabbitai pause'
}

const foreignPause = {
  id: 2,
  created_at: '2026-12-24T06:01:00Z',
  user: { login: 'reviewer' },
  author_association: 'MEMBER',
  body: '@coderabbitai pause'
}

describe.skipIf(!canRunWorkflowSteps)('pause and resume workflow steps', () => {
  it('posts pause when CodeRabbit is not paused, and leaves a confirmed pause in place', () => {
    const open = runWorkflowStep('Pause CodeRabbit for the Claude review', [])
    expect(open.result.status).toBe(0)
    expect(open.output).toContain('CodeRabbit paused pull request 1')
    expect(open.log).toContain('@coderabbitai pause')
    expect(open.githubOutput).toContain('resume=true')

    const paused = runWorkflowStep('Pause CodeRabbit for the Claude review', [
      {
        id: 1,
        created_at: '2026-12-24T06:00:00Z',
        user: { login: 'coderabbitai[bot]' },
        body: '## Reviews paused'
      }
    ])
    expect(paused.result.status).toBe(0)
    expect(paused.output).toContain('CodeRabbit is already paused on pull request 1')
    expect(paused.log).not.toContain('@coderabbitai pause')
  })

  it('resumes a leftover pause from this workflow, and leaves someone else paused', () => {
    const owned = runWorkflowStep('Resume a pause this workflow left behind', [workflowPause])
    expect(owned.result.status).toBe(0)
    expect(owned.output).toContain('CodeRabbit resumed pull request 1')
    expect(owned.log).toContain('@coderabbitai resume')

    const foreign = runWorkflowStep('Resume a pause this workflow left behind', [
      workflowPause,
      foreignPause
    ])
    expect(foreign.result.status).toBe(0)
    expect(foreign.output).toContain('No leftover pause from this workflow')
    expect(foreign.log).not.toContain('@coderabbitai resume')
  })

  it('posts resume when this workflow owns the pause, and leaves someone else paused', () => {
    const owned = runWorkflowStep('Resume CodeRabbit after the Claude review', [workflowPause])
    expect(owned.output).toContain('CodeRabbit resumed pull request 1')
    expect(owned.result.status).toBe(0)
    expect(owned.log).toContain('@coderabbitai resume')

    const foreign = runWorkflowStep('Resume CodeRabbit after the Claude review', [
      workflowPause,
      foreignPause
    ])
    expect(foreign.result.status).toBe(0)
    expect(foreign.output).toContain("is not this workflow's")
    expect(foreign.log).not.toContain('@coderabbitai resume')
  })

  it('resumes a pause this workflow posted after CodeRabbit said reviews resumed', () => {
    const resumed = runWorkflowStep('Resume CodeRabbit after the Claude review', [
      {
        id: 1,
        created_at: '2026-12-24T06:00:00Z',
        user: { login: 'reviewer' },
        author_association: 'MEMBER',
        body: '@coderabbitai pause'
      },
      {
        id: 2,
        created_at: '2026-12-24T06:01:00Z',
        updated_at: '2026-12-24T06:01:00Z',
        user: { login: 'coderabbitai[bot]' },
        body: 'Reviews have resumed.'
      },
      {
        id: 3,
        created_at: '2026-12-24T06:02:00Z',
        user: { login: 'github-actions[bot]' },
        author_association: 'NONE',
        body: '@coderabbitai pause'
      },
      {
        id: 4,
        created_at: '2026-12-24T06:02:10Z',
        updated_at: '2026-12-24T06:02:10Z',
        user: { login: 'coderabbitai[bot]' },
        body: 'Reviews paused.'
      }
    ])
    expect(resumed.result.status).toBe(0)
    expect(resumed.log).toContain('@coderabbitai resume')
  })

  it('resumes when CodeRabbit confirms the pause in its summary', () => {
    const pausedSummary = {
      id: 2,
      created_at: '2026-12-24T06:01:00Z',
      updated_at: '2026-12-24T06:01:00Z',
      user: { login: 'coderabbitai[bot]' },
      body: '<!-- summarize by coderabbit -->\n## Reviews paused'
    }
    expect(codeRabbitPauseOwnedByWorkflow([workflowPause, pausedSummary])).toBe(true)
    const resumed = runWorkflowStep('Resume CodeRabbit after the Claude review', [
      workflowPause,
      pausedSummary
    ])
    expect(resumed.result.status).toBe(0)
    expect(resumed.log).toContain('@coderabbitai resume')
  })

  it('does not start the review path when CodeRabbit never confirms the pause', () => {
    const paused = runWorkflowStep('Pause CodeRabbit for the Claude review', [], { silent: true })
    expect(paused.result.status).not.toBe(0)
    expect(paused.output).toContain('CodeRabbit did not confirm the pause')
    expect(paused.log).toContain('@coderabbitai pause')
  }, 20000)

  it('asks CodeRabbit to review a head that changed during the pause', () => {
    const changed = runWorkflowStep('Resume CodeRabbit after the Claude review', [workflowPause], {
      headSha: 'fff999'
    })
    expect(changed.result.status).toBe(0)
    expect(changed.log).toContain('@coderabbitai review')
    expect(changed.output).toContain('Asked CodeRabbit to review fff999')

    const same = runWorkflowStep('Resume CodeRabbit after the Claude review', [workflowPause])
    expect(same.result.status).toBe(0)
    expect(same.log).not.toContain('@coderabbitai review')
  })

  it('reports an unanswered resume on the pull request', () => {
    const unanswered = runWorkflowStep('Resume CodeRabbit after the Claude review', [workflowPause], {
      silent: true
    })
    expect(unanswered.result.status).not.toBe(0)
    expect(unanswered.output).toContain('CodeRabbit did not confirm the resume')
    expect(unanswered.log).toContain('@coderabbitai resume')
    expect(
      unanswered.comments.some((comment) =>
        String(comment.body).includes('CodeRabbit may still be paused')
      )
    ).toBe(true)
  }, 20000)

  it('records one fallback failure when GitHub stores the comment and the post still fails', () => {
    const marker = fallbackFailureMarker('abc123', 'def456')
    const earlier = {
      id: 1,
      created_at: new Date().toISOString(),
      user: { login: 'github-actions[bot]' },
      body: marker
    }
    const lost = runWorkflowStep('Record that Claude did not review this head', [earlier], {
      loseResponse: true
    })
    expect(lost.result.status).toBe(0)
    expect(lost.comments.filter((comment) => String(comment.body).includes(marker))).toHaveLength(2)

    const fresh = runWorkflowStep('Record that Claude did not review this head', [], {
      loseResponse: true
    })
    expect(fresh.result.status).toBe(0)
    expect(fresh.comments.filter((comment) => String(comment.body).includes(marker))).toHaveLength(1)
  })
})

describe('pause and resume command permissions', () => {
  const pause = (login, extra = {}) => ({ user: { login }, body: '@coderabbitai pause', ...extra })

  it('looks up each command author once and ignores a permission already on the comment', () => {
    const asked = []
    const comments = withCommandPermissions(
      [
        pause('writer'),
        pause('writer'),
        pause('stranger', { permission: 'admin', author_association: 'CONTRIBUTOR' }),
        { user: { login: 'talker' }, body: 'Looks good', permission: 'admin' },
        pause('github-actions[bot]')
      ],
      (login) => {
        asked.push(login)
        return login === 'writer' ? 'write' : 'read'
      }
    )
    expect(asked).toEqual(['writer', 'stranger'])
    expect(comments.map((comment) => comment.permission)).toEqual([
      'write',
      'write',
      'read',
      undefined,
      undefined
    ])
    expect(codeRabbitReviewsPaused({ checks: [], comments: [comments[0]] })).toBe(true)
    expect(codeRabbitReviewsPaused({ checks: [], comments: [comments[2]] })).toBe(false)
  })

  it.skipIf(!canRunWorkflowSteps)('ignores a pause from someone without write access', () => {
    const step = 'Resume CodeRabbit after the Claude review'
    const read = runWorkflowStep(step, [workflowPause, foreignPause], { permission: 'read' })
    expect(read.result.status).toBe(0)
    expect(read.log).toContain('@coderabbitai resume')
  })

  it.skipIf(!canRunWorkflowSteps)('stops when a permission cannot be read', () => {
    const resume = runWorkflowStep(
      'Resume CodeRabbit after the Claude review',
      [workflowPause, foreignPause],
      { permission: '' }
    )
    expect(resume.result.status).not.toBe(0)
    expect(resume.log).not.toContain('body=@coderabbitai resume')
    expect(resume.log).toContain('pause ownership could not be read')

    const before = runWorkflowStep('Pause CodeRabbit for the Claude review', [foreignPause], {
      permission: ''
    })
    expect(before.result.status).not.toBe(0)
    expect(before.log).toBe('')
  }, 20000)
})

describe('earlierReviewedHeads', () => {
  const sha = (letter) => letter.repeat(40)
  const marker = (head, time, login = 'github-actions[bot]') => ({
    user: { login },
    created_at: time,
    body: fallbackMarker(head, sha('0'))
  })
  const review = (head, time, body = 'Actionable comments posted: 1') => ({
    user: { login: 'coderabbitai[bot]' },
    state: 'COMMENTED',
    commit_id: head,
    submitted_at: time,
    body
  })

  it('lists heads that Claude or CodeRabbit finished, newest first', () => {
    expect(
      earlierReviewedHeads({
        comments: [
          marker(sha('a'), '2026-12-24T01:00:00Z'),
          marker(sha('d'), '2026-12-24T04:00:00Z', 'stranger')
        ],
        reviews: [review(sha('b'), '2026-12-24T02:00:00Z'), review(sha('c'), '2026-12-24T03:00:00Z', '')],
        events: [],
        sha: sha('e')
      })
    ).toEqual([
      { sha: sha('b'), base: '' },
      { sha: sha('a'), base: sha('0') }
    ])
  })

  it('drops reviews from before a base branch change, and lists nothing for the same head', () => {
    const comments = [marker(sha('a'), '2026-12-24T01:00:00Z'), marker(sha('b'), '2026-12-24T03:00:00Z')]
    const events = [[{ event: 'base_ref_changed', created_at: '2026-12-24T02:00:00Z' }]]
    expect(earlierReviewedHeads({ comments, reviews: [], events, sha: sha('e') })).toEqual([
      { sha: sha('b'), base: sha('0') }
    ])
    expect(earlierReviewedHeads({ comments, reviews: [], events, sha: sha('b') })).toEqual([])
  })
})

describe.skipIf(!canRunWorkflowSteps)('saved review diff', () => {
  function repo() {
    const dir = mkdtempSync(join(tmpdir(), 'coderabbit-scope-'))
    const git = (...args) => {
      const result = spawnSync(
        'git',
        ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args],
        { cwd: dir, encoding: 'utf8' }
      )
      if (result.status !== 0) throw new Error(result.stderr)
      return result.stdout.trim()
    }
    const commit = (file, text) => {
      writeFileSync(join(dir, file), `${text}\n`)
      git('add', '.')
      git('commit', '-qm', text)
      return git('rev-parse', 'HEAD')
    }
    git('init', '-q', '-b', 'main')
    const base = commit('start.txt', 'start')
    git('checkout', '-q', '-b', 'feature')
    return { git, commit, base, dir }
  }
  function save({ dir }, base, head, reviewed, events = '[[]]', usedBase = base) {
    const out = mkdtempSync(join(tmpdir(), 'coderabbit-diff-'))
    const comments = reviewed.map((sha, index) => ({
      user: { login: 'github-actions[bot]' },
      created_at: `2026-12-24T0${index + 1}:00:00Z`,
      body: fallbackMarker(sha, usedBase)
    }))
    writeFileSync(join(out, 'issue-comments.json'), JSON.stringify([comments]))
    writeFileSync(join(out, 'pull-reviews.json'), '[[]]')
    const run = runWorkflowStep('Save the diff to review', [], {
      cwd: dir,
      env: { REVIEW_DIR: out, BASE_SHA: base, HEAD_SHA: head, GH_EVENTS: events }
    })
    expect(run.output).not.toContain('unexpected gh')
    expect(run.result.status).toBe(0)
    return {
      diff: readFileSync(join(out, 'review.diff'), 'utf8'),
      full: readFileSync(join(out, 'pr.diff'), 'utf8'),
      scope: run.githubOutput
    }
  }

  it('covers everything first, then only the new changes', () => {
    const r = repo()
    const first = r.commit('one.txt', 'first change')
    const second = r.commit('two.txt', 'second change')
    const whole = save(r, r.base, first, [])
    expect(whole.diff).toContain('first change')
    expect(whole.scope).toContain('whole pull request')
    const later = save(r, r.base, second, [first])
    expect(later.diff).toContain('second change')
    expect(later.diff).not.toContain('first change')
    expect(later.full).toContain('first change')
    expect(later.scope).toContain(`only the changes since ${first}`)
  })

  it('leaves out other files that came from merging the base branch', () => {
    const r = repo()
    const first = r.commit('a file [1].txt', 'first change')
    r.git('checkout', '-q', 'main')
    const base = r.commit('other.txt', 'already on main')
    r.git('checkout', '-q', 'feature')
    r.git('merge', '-q', '--no-edit', 'main')
    const head = r.commit('a file [1].txt', 'fixed change')
    const later = save(r, base, head, [first])
    expect(later.diff).toContain('fixed change')
    expect(later.diff).not.toContain('already on main')
  })

  it('shows a base change that the merge dropped, even when the file did not change', () => {
    const r = repo()
    writeFileSync(join(r.dir, 'shared.txt'), 'one\ntwo\nthree\n')
    const start = r.commit('kept.txt', 'kept')
    r.git('checkout', '-q', 'main')
    r.git('merge', '-q', '--ff-only', start)
    r.git('checkout', '-q', 'feature')
    writeFileSync(join(r.dir, 'shared.txt'), 'ONE\ntwo\nthree\n')
    const first = r.commit('one.txt', 'first change')
    r.git('checkout', '-q', 'main')
    writeFileSync(join(r.dir, 'shared.txt'), 'one\ntwo\nsecurity fix\n')
    const base = r.commit('other.txt', 'already on main')
    r.git('checkout', '-q', 'feature')
    r.git('merge', '-q', '--no-edit', '-s', 'ours', 'main')
    r.git('checkout', '-q', 'main', '--', 'other.txt')
    const head = r.commit('two.txt', 'second change')
    const later = save(r, base, head, [first])
    expect(later.diff).toContain('-security fix')
    expect(later.diff).toContain('second change')
    expect(later.diff).not.toContain('first change')
    expect(later.diff).not.toContain('already on main')
  })

  it('starts from an older reviewed commit when a force push dropped the newest one', () => {
    const r = repo()
    const first = r.commit('one.txt', 'first change')
    const dropped = r.commit('two.txt', 'dropped change')
    r.git('reset', '-q', '--hard', first)
    const head = r.commit('two.txt', 'replacement change')
    const later = save(r, r.base, head, [first, dropped])
    expect(later.diff).toContain('replacement change')
    expect(later.diff).not.toContain('first change')
    expect(later.scope).toContain(`only the changes since ${first}`)
  })

  it('covers everything when the earlier review used a base outside the current one', () => {
    const r = repo()
    const newer = r.commit('stacked.txt', 'stacked change')
    const first = r.commit('one.txt', 'first change')
    const head = r.commit('two.txt', 'second change')
    const run = save(r, r.base, head, [first], '[[]]', newer)
    expect(run.diff).toBe(run.full)
    expect(run.diff).toContain('stacked change')
  })

  it('covers everything after a force push, a base change, or an unreadable event list', () => {
    const r = repo()
    const first = r.commit('one.txt', 'first change')
    const second = r.commit('two.txt', 'second change')
    const moved = JSON.stringify([[{ event: 'base_ref_changed', created_at: '2026-12-25T00:00:00Z' }]])
    for (const run of [
      save(r, r.base, second, ['f'.repeat(40)]),
      save(r, r.base, second, [first], moved),
      save(r, r.base, second, [first], '')
    ]) {
      expect(run.diff).toBe(run.full)
      expect(run.scope).toContain('whole pull request')
    }
  })
})

describe('codeRabbitReviewsPaused', () => {
  it('treats a CodeRabbit pause check or pause comment as paused', () => {
    expect(
      checkIndicatesPausedReview({
        name: 'CodeRabbit',
        app: { slug: 'coderabbitai' },
        output: { title: 'Review paused' }
      })
    ).toBe(true)
    expect(
      commentIndicatesPausedReview({
        user: { login: 'coderabbitai[bot]' },
        body: '## Reviews paused'
      })
    ).toBe(true)
    expect(
      commentIndicatesPausedReview({
        user: { login: 'coderabbitai[bot]' },
        body: '> ## Reviews paused'
      })
    ).toBe(true)
    expect(
      commentIndicatesPausedReview({
        user: { login: 'coderabbitai[bot]' },
        body: 'Reviews paused because the rate limit was reached.'
      })
    ).toBe(false)
    expect(
      commentIndicatesPausedReview({
        user: { login: 'coderabbitai[bot]' },
        body: 'Reviews paused.'
      })
    ).toBe(true)
    expect(
      commentIndicatesResumedReview({
        user: { login: 'coderabbitai[bot]' },
        body: 'Reviews have resumed. Review rate limited. More included reviews will be available in 6 minutes.'
      })
    ).toBe(true)
    expect(
      codeRabbitReviewsPaused({
        checks: [
          {
            check_runs: [
              {
                name: 'CodeRabbit',
                app: { slug: 'coderabbitai' },
                output: { title: 'Review rate limited' }
              }
            ]
          }
        ],
        comments: []
      })
    ).toBe(false)
  })

  it('keeps an earlier pause when a later rate-limit notice hides it', () => {
    expect(
      codeRabbitReviewsPaused({
        checks: [
          {
            check_runs: [
              {
                id: 1,
                name: 'CodeRabbit',
                app: { slug: 'coderabbitai' },
                completed_at: '2026-12-24T01:00:00Z',
                output: { title: 'Review paused' }
              },
              {
                id: 2,
                name: 'CodeRabbit',
                app: { slug: 'coderabbitai' },
                completed_at: '2026-12-24T02:00:00Z',
                output: { title: 'Review rate limited' }
              }
            ]
          }
        ],
        comments: [
          {
            id: 2,
            updated_at: '2026-12-24T02:00:00Z',
            user: { login: 'coderabbitai[bot]' },
            body: '<!-- summarize by coderabbit -->\n## Review limit reached'
          }
        ]
      })
    ).toBe(true)
    expect(
      codeRabbitConfirmsPaused({
        checks: [
          {
            check_runs: [
              {
                id: 1,
                name: 'CodeRabbit',
                app: { slug: 'coderabbitai' },
                completed_at: '2026-12-24T01:00:00Z',
                output: { title: 'Review paused' }
              },
              {
                id: 2,
                name: 'CodeRabbit',
                app: { slug: 'coderabbitai' },
                completed_at: '2026-12-24T02:00:00Z',
                output: { title: 'Review rate limited' }
              }
            ]
          }
        ],
        comments: [
          {
            id: 2,
            updated_at: '2026-12-24T02:00:00Z',
            user: { login: 'coderabbitai[bot]' },
            body: '<!-- summarize by coderabbit -->\n## Review limit reached'
          }
        ]
      })
    ).toBe(true)
  })

  it('treats a resume command after an old pause check as not paused', () => {
    expect(
      codeRabbitReviewsPaused({
        checks: [
          {
            check_runs: [
              {
                id: 1,
                name: 'CodeRabbit',
                app: { slug: 'coderabbitai' },
                completed_at: '2026-12-24T01:00:00Z',
                output: { title: 'Review paused' }
              }
            ]
          }
        ],
        comments: [
          {
            id: 2,
            created_at: '2026-12-24T02:00:00Z',
            user: { login: 'github-actions[bot]' },
            body: '@coderabbitai resume'
          },
          {
            id: 3,
            updated_at: '2026-12-24T02:01:00Z',
            user: { login: 'coderabbitai[bot]' },
            body: '<!-- summarize by coderabbit -->\n## Review limit reached'
          }
        ]
      })
    ).toBe(false)
    expect(
      codeRabbitConfirmsPaused({
        checks: [
          {
            check_runs: [
              {
                id: 1,
                name: 'CodeRabbit',
                app: { slug: 'coderabbitai' },
                completed_at: '2026-12-24T01:00:00Z',
                output: { title: 'Review paused' }
              }
            ]
          }
        ],
        comments: [
          {
            id: 2,
            created_at: '2026-12-24T02:00:00Z',
            user: { login: 'github-actions[bot]' },
            body: '@coderabbitai resume'
          },
          {
            id: 3,
            updated_at: '2026-12-24T02:01:00Z',
            user: { login: 'coderabbitai[bot]' },
            body: '<!-- summarize by coderabbit -->\n## Review limit reached'
          }
        ]
      })
    ).toBe(false)
  })

  it('does not let a pause command confirm the pause', () => {
    expect(
      codeRabbitConfirmsPaused({
        checks: [
          {
            check_runs: [
              {
                id: 1,
                name: 'CodeRabbit',
                app: { slug: 'coderabbitai' },
                completed_at: '2026-12-24T01:00:00Z',
                output: { title: 'Review paused' }
              }
            ]
          }
        ],
        comments: [
          {
            id: 2,
            created_at: '2026-12-24T02:00:00Z',
            user: { login: 'github-actions[bot]' },
            body: '@coderabbitai resume'
          },
          {
            id: 3,
            created_at: '2026-12-24T03:00:00Z',
            user: { login: 'github-actions[bot]' },
            body: '@coderabbitai pause'
          }
        ]
      })
    ).toBe(false)
  })

  it('keeps a pause command when the summary was replaced and this head has no pause check', () => {
    const input = {
      checks: [
        {
          check_runs: [
            {
              id: 2,
              name: 'CodeRabbit',
              app: { slug: 'coderabbitai' },
              completed_at: '2026-12-24T02:00:00Z',
              output: { title: 'Review rate limited' }
            }
          ]
        }
      ],
      comments: [
        {
          id: 1,
          created_at: '2026-12-24T01:00:00Z',
          user: { login: 'lejio' },
          permission: 'admin',
          body: '@coderabbitai pause'
        },
        {
          id: 3,
          updated_at: '2026-12-24T02:01:00Z',
          user: { login: 'coderabbitai[bot]' },
          body: '<!-- summarize by coderabbit -->\n## Review limit reached'
        }
      ]
    }
    expect(codeRabbitReviewsPaused(input)).toBe(true)
    expect(codeRabbitConfirmsPaused(input)).toBe(false)
  })

  it('treats a later CodeRabbit summary that is not paused as resumed', () => {
    expect(
      codeRabbitReviewsPaused({
        checks: [
          {
            check_runs: [
              {
                id: 1,
                name: 'CodeRabbit',
                app: { slug: 'coderabbitai' },
                completed_at: '2026-12-24T01:00:00Z',
                output: { title: 'Review paused' }
              }
            ]
          }
        ],
        comments: [
          {
            id: 2,
            updated_at: '2026-12-24T02:00:00Z',
            user: { login: 'coderabbitai[bot]' },
            body: '<!-- summarize by coderabbit -->\n## Walkthrough'
          }
        ]
      })
    ).toBe(false)
  })

  it('keeps the pause when a later finished check arrives and the summary still says paused', () => {
    expect(
      codeRabbitReviewsPaused({
        checks: [
          {
            check_runs: [
              {
                id: 1,
                name: 'CodeRabbit',
                app: { slug: 'coderabbitai' },
                completed_at: '2026-12-24T01:00:00Z',
                output: { title: 'Review paused' }
              },
              {
                id: 2,
                name: 'CodeRabbit',
                app: { slug: 'coderabbitai' },
                completed_at: '2026-12-24T02:00:00Z',
                output: { title: 'Review completed' }
              }
            ]
          }
        ],
        comments: [
          {
            id: 3,
            updated_at: '2026-12-24T02:01:00Z',
            user: { login: 'coderabbitai[bot]' },
            body: '<!-- summarize by coderabbit -->\n## Reviews paused'
          }
        ]
      })
    ).toBe(true)
  })

  it('clears a late pause when CodeRabbit later says reviews have resumed', () => {
    const comments = [
      {
        id: 1,
        created_at: '2026-12-24T06:00:00Z',
        user: { login: 'github-actions[bot]' },
        body: '@coderabbitai pause'
      },
      {
        id: 2,
        created_at: '2026-12-24T06:03:00Z',
        user: { login: 'github-actions[bot]' },
        body: '@coderabbitai resume'
      },
      {
        id: 3,
        created_at: '2026-12-24T06:03:20Z',
        updated_at: '2026-12-24T06:03:20Z',
        user: { login: 'coderabbitai[bot]' },
        body: 'Reviews paused.'
      },
      {
        id: 4,
        created_at: '2026-12-24T06:03:30Z',
        updated_at: '2026-12-24T06:03:30Z',
        user: { login: 'coderabbitai[bot]' },
        body: 'Reviews have resumed. Review rate limited. More included reviews will be available in 6 minutes.'
      }
    ]
    expect(codeRabbitConfirmsPaused({ checks: [], comments })).toBe(false)
    expect(codeRabbitReviewsPaused({ checks: [], comments })).toBe(false)
  })

  it('treats a current pause comment as paused even if the latest check is the rate limit', () => {
    expect(
      codeRabbitReviewsPaused({
        checks: [
          {
            check_runs: [
              {
                id: 2,
                name: 'CodeRabbit',
                app: { slug: 'coderabbitai' },
                completed_at: '2026-12-24T02:00:00Z',
                output: { title: 'Review rate limited' }
              }
            ]
          }
        ],
        comments: [
          {
            id: 3,
            updated_at: '2026-12-24T02:01:00Z',
            user: { login: 'coderabbitai[bot]' },
            body: '## Reviews paused'
          }
        ]
      })
    ).toBe(true)
  })

  it('skips Claude when CodeRabbit is still reviewing the head', () => {
    expect(
      codeRabbitBusyHead({
        sha: 'abc',
        checks: [
          {
            check_runs: [
              {
                name: 'CodeRabbit',
                app: { slug: 'coderabbitai' },
                head_sha: 'abc',
                status: 'in_progress'
              }
            ]
          }
        ],
        reviews: []
      })
    ).toEqual({ skip: true, reason: 'CodeRabbit is still reviewing abc' })
    expect(
      codeRabbitBusyHead({
        sha: 'abc',
        checks: [
          {
            check_runs: [
              {
                name: 'CodeRabbit',
                app: { slug: 'coderabbitai' },
                head_sha: 'abc',
                status: 'completed',
                conclusion: 'success',
                output: { title: 'Review completed' }
              }
            ]
          }
        ],
        reviews: []
      })
    ).toEqual({ skip: true, reason: 'CodeRabbit already reviewed abc' })
    expect(
      codeRabbitBusyHead({
        sha: 'abc',
        checks: [
          {
            check_runs: [
              {
                name: 'CodeRabbit',
                app: { slug: 'coderabbitai' },
                head_sha: 'abc',
                status: 'completed',
                output: { title: 'Review rate limited' }
              }
            ]
          }
        ],
        reviews: []
      })
    ).toEqual({ skip: false, reason: 'CodeRabbit is not reviewing abc' })
    expect(
      codeRabbitBusyHead({
        sha: 'abc',
        checks: [
          {
            check_runs: [
              {
                name: 'CodeRabbit',
                app: { slug: 'coderabbitai' },
                head_sha: 'abc',
                status: 'completed',
                output: { title: 'Review rate limited' }
              }
            ]
          }
        ],
        reviews: [
          [{ user: { login: 'coderabbitai[bot]' }, commit_id: 'abc', state: 'COMMENTED', body: '' }]
        ]
      })
    ).toEqual({ skip: false, reason: 'CodeRabbit is not reviewing abc' })
  })

  it('treats a pause as this workflow\'s only when every pause since the last resume is its own', () => {
    expect(
      codeRabbitPauseOwnedByWorkflow([
        {
          id: 1,
          created_at: '2026-12-24T01:00:00Z',
          user: { login: 'github-actions[bot]' },
          body: '@coderabbitai pause'
        }
      ])
    ).toBe(true)
    expect(
      codeRabbitPauseOwnedByWorkflow([
        {
          id: 1,
          created_at: '2026-12-24T01:00:00Z',
          user: { login: 'github-actions[bot]' },
          body: '@coderabbitai pause'
        },
        {
          id: 2,
          created_at: '2026-12-24T01:05:00Z',
          user: { login: 'lejio' },
          permission: 'admin',
          body: '@coderabbitai pause'
        }
      ])
    ).toBe(false)
    expect(
      codeRabbitPauseOwnedByWorkflow([
        {
          id: 1,
          created_at: '2026-12-24T01:00:00Z',
          user: { login: 'github-actions[bot]' },
          body: '@coderabbitai pause'
        },
        {
          id: 2,
          created_at: '2026-12-24T01:10:00Z',
          user: { login: 'github-actions[bot]' },
          body: '@coderabbitai resume'
        }
      ])
    ).toBe(false)
    expect(
      codeRabbitPauseOwnedByWorkflow([
        {
          id: 1,
          created_at: '2026-12-24T01:00:00Z',
          user: { login: 'lejio' },
          permission: 'admin',
          body: '@coderabbitai pause'
        },
        {
          id: 2,
          created_at: '2026-12-24T01:05:00Z',
          user: { login: 'lejio' },
          permission: 'admin',
          body: '@coderabbitai resume'
        },
        {
          id: 3,
          created_at: '2026-12-24T01:10:00Z',
          user: { login: 'github-actions[bot]' },
          body: '@coderabbitai pause'
        }
      ])
    ).toBe(true)
  })

  it('does not treat the resume command as CodeRabbit acknowledgement', () => {
    const checks = [
      {
        check_runs: [
          {
            id: 1,
            name: 'CodeRabbit',
            app: { slug: 'coderabbitai' },
            completed_at: '2026-12-24T01:00:00Z',
            output: { title: 'Review paused' }
          }
        ]
      }
    ]
    const comments = [
      {
        id: 2,
        created_at: '2026-12-24T02:00:00Z',
        user: { login: 'github-actions[bot]' },
        body: '@coderabbitai resume'
      },
      {
        id: 3,
        updated_at: '2026-12-24T01:30:00Z',
        user: { login: 'coderabbitai[bot]' },
        body: '<!-- summarize by coderabbit -->\n## Review limit reached'
      }
    ]
    expect(codeRabbitReviewsPaused({ checks, comments })).toBe(false)
    expect(codeRabbitAcknowledgedResume({ checks, comments })).toBe(false)
    expect(
      codeRabbitAcknowledgedResume({
        checks: [
          {
            check_runs: [
              ...checks[0].check_runs,
              {
                id: 4,
                name: 'CodeRabbit',
                app: { slug: 'coderabbitai' },
                completed_at: '2026-12-24T02:01:00Z',
                output: { title: 'Review rate limited' }
              }
            ]
          }
        ],
        comments
      })
    ).toBe(true)
  })

  it('does not acknowledge a resume when a later pause is still confirmed', () => {
    const input = {
      checks: [
        {
          check_runs: [
            {
              id: 3,
              name: 'CodeRabbit',
              app: { slug: 'coderabbitai' },
              completed_at: '2026-12-24T02:01:00Z',
              output: { title: 'Review paused' }
            },
            {
              id: 4,
              name: 'CodeRabbit',
              app: { slug: 'coderabbitai' },
              completed_at: '2026-12-24T02:02:00Z',
              output: { title: 'Review rate limited' }
            },
            {
              id: 5,
              name: 'CodeRabbit',
              app: { slug: 'coderabbitai' },
              status: 'completed',
              conclusion: 'success',
              completed_at: '2026-12-24T02:03:00Z',
              output: { title: 'Review completed' }
            }
          ]
        }
      ],
      comments: [
        {
          id: 2,
          created_at: '2026-12-24T02:00:00Z',
          user: { login: 'github-actions[bot]' },
          body: '@coderabbitai resume'
        },
        {
          id: 6,
          updated_at: '2026-12-24T02:02:30Z',
          user: { login: 'coderabbitai[bot]' },
          body: '<!-- summarize by coderabbit -->\n## Review limit reached'
        }
      ]
    }
    expect(codeRabbitConfirmsPaused(input)).toBe(true)
    expect(codeRabbitAcknowledgedResume(input)).toBe(false)
  })

  it('ignores a pause or resume command from an account with no repository association', () => {
    const input = {
      checks: [],
      comments: [
        {
          id: 1,
          created_at: '2026-12-24T01:00:00Z',
          user: { login: 'stranger' },
          author_association: 'CONTRIBUTOR',
          permission: 'read',
          body: '@coderabbitai pause'
        }
      ]
    }
    expect(codeRabbitReviewsPaused(input)).toBe(false)
    expect(
      codeRabbitPauseOwnedByWorkflow([
        {
          id: 1,
          created_at: '2026-12-24T01:00:00Z',
          user: { login: 'github-actions[bot]' },
          body: '@coderabbitai pause'
        },
        {
          id: 2,
          created_at: '2026-12-24T01:05:00Z',
          user: { login: 'stranger' },
          author_association: 'CONTRIBUTOR',
          permission: 'read',
          body: '@coderabbitai resume'
        }
      ])
    ).toBe(true)
  })

  it('keeps a pause when the current summary says the review is still processing', () => {
    expect(
      codeRabbitReviewsPaused({
        checks: [
          {
            check_runs: [
              {
                id: 1,
                name: 'CodeRabbit',
                app: { slug: 'coderabbitai' },
                completed_at: '2026-12-24T01:00:00Z',
                output: { title: 'Review paused' }
              }
            ]
          }
        ],
        comments: [
          {
            id: 2,
            updated_at: '2026-12-24T02:00:00Z',
            user: { login: 'coderabbitai[bot]' },
            body: '<!-- summarize by coderabbit -->\nCurrently processing new changes in this PR'
          }
        ]
      })
    ).toBe(true)
  })

  it('ignores a pause that CodeRabbit already resumed when deciding who owns the next pause', () => {
    const comments = [
      {
        id: 1,
        created_at: '2026-12-24T01:00:00Z',
        user: { login: 'lejio' },
        permission: 'admin',
        body: '@coderabbitai pause'
      },
      {
        id: 2,
        created_at: '2026-12-24T01:05:00Z',
        updated_at: '2026-12-24T01:05:00Z',
        user: { login: 'coderabbitai[bot]' },
        body: 'Reviews have resumed. Review rate limited. More included reviews will be available in 6 minutes.'
      },
      {
        id: 3,
        created_at: '2026-12-24T01:10:00Z',
        user: { login: 'github-actions[bot]' },
        body: '@coderabbitai pause'
      }
    ]
    expect(codeRabbitPauseOwnedByWorkflow(comments)).toBe(true)
    expect(
      codeRabbitPauseOwnedByWorkflow([
        ...comments,
        {
          id: 4,
          created_at: '2026-12-24T01:15:00Z',
          user: { login: 'lejio' },
          permission: 'admin',
          body: '@coderabbitai pause'
        }
      ])
    ).toBe(false)
    expect(
      codeRabbitPauseOwnedByWorkflow([
        comments[0],
        {
          id: 2,
          created_at: '2026-12-24T01:05:00Z',
          updated_at: '2026-12-24T01:05:00Z',
          user: { login: 'coderabbitai[bot]' },
          body: '<!-- summarize by coderabbit -->\n## Review limit reached'
        },
        comments[2]
      ])
    ).toBe(false)
    expect(
      codeRabbitPauseOwnedByWorkflow([
        comments[0],
        {
          id: 2,
          created_at: '2026-12-24T01:05:00Z',
          updated_at: '2026-12-24T01:05:00Z',
          user: { login: 'coderabbitai[bot]' },
          body: '<!-- summarize by coderabbit -->\nReview completed'
        },
        comments[2]
      ])
    ).toBe(true)
    expect(
      codeRabbitPauseOwnedByWorkflow([
        {
          id: 1,
          created_at: '2026-12-24T01:00:00Z',
          user: { login: 'github-actions[bot]' },
          body: '@coderabbitai pause'
        },
        {
          id: 2,
          created_at: '2026-12-24T01:05:00Z',
          updated_at: '2026-12-24T01:05:00Z',
          user: { login: 'coderabbitai[bot]' },
          body: '<!-- summarize by coderabbit -->\n## Reviews paused'
        }
      ])
    ).toBe(true)
  })

  it('does not treat a person pausing after a checkbox resume as this workflow\'s pause', () => {
    const edits = [
      {
        editedAt: '2026-12-24T01:10:00Z',
        body: '## Reviews paused\n- [x] <!-- {"checkboxId":"resume"} --> Resume reviews'
      }
    ]
    expect(
      codeRabbitPauseOwnedByWorkflow(
        [
          {
            id: 1,
            created_at: '2026-12-24T01:00:00Z',
            user: { login: 'github-actions[bot]' },
            body: '@coderabbitai pause'
          },
          {
            id: 2,
            created_at: '2026-12-24T01:05:00Z',
            user: { login: 'lejio' },
            permission: 'admin',
            body: '@coderabbitai pause'
          },
          {
            id: 3,
            created_at: '2026-12-24T01:20:00Z',
            user: { login: 'github-actions[bot]' },
            body: '@coderabbitai pause'
          }
        ],
        edits
      )
    ).toBe(true)
    expect(
      codeRabbitPauseOwnedByWorkflow(
        [
          {
            id: 1,
            created_at: '2026-12-24T01:00:00Z',
            user: { login: 'github-actions[bot]' },
            body: '@coderabbitai pause'
          },
          {
            id: 3,
            created_at: '2026-12-24T01:20:00Z',
            user: { login: 'lejio' },
            permission: 'admin',
            body: '@coderabbitai pause'
          }
        ],
        edits
      )
    ).toBe(false)
  })

  it('keeps a pause this workflow posted when CodeRabbit already confirmed it', () => {
    expect(pauseStepDecision({ paused: true, confirmed: true, owned: true })).toEqual({
      post: false,
      resume: true
    })
    expect(pauseStepDecision({ paused: true, confirmed: true, owned: false })).toEqual({
      post: false,
      resume: false
    })
    expect(pauseStepDecision({ paused: true, confirmed: false, owned: false })).toEqual({
      post: true,
      resume: false
    })
    expect(pauseStepDecision({ paused: false, confirmed: false, owned: false })).toEqual({
      post: true,
      resume: true
    })
  })

  it('treats a checked Resume reviews box in the summary history as resumed', () => {
    const edits = exportCodeRabbitCommentEdits([
      {
        data: {
          repository: {
            pullRequest: {
              comments: {
                nodes: [
                  {
                    author: { login: 'coderabbitai[bot]' },
                    userContentEdits: {
                      nodes: [
                        {
                          editedAt: '2026-12-24T01:30:00Z',
                          diff: '## Reviews paused\n- [x] <!-- {"checkboxId":"resume"} --> Resume reviews'
                        }
                      ]
                    }
                  }
                ]
              }
            }
          }
        }
      }
    ])
    expect(
      codeRabbitReviewsPaused({
        checks: [
          {
            check_runs: [
              {
                id: 1,
                name: 'CodeRabbit',
                app: { slug: 'coderabbitai' },
                completed_at: '2026-12-24T01:00:00Z',
                output: { title: 'Review paused' }
              },
              {
                id: 2,
                name: 'CodeRabbit',
                app: { slug: 'coderabbitai' },
                completed_at: '2026-12-24T02:00:00Z',
                output: { title: 'Review rate limited' }
              }
            ]
          }
        ],
        comments: [
          {
            id: 3,
            updated_at: '2026-12-24T02:01:00Z',
            user: { login: 'coderabbitai[bot]' },
            body: '<!-- summarize by coderabbit -->\n## Review limit reached'
          }
        ],
        edits
      })
    ).toBe(false)
  })

  it('treats a resume command with trailing text as a resume', () => {
    expect(
      codeRabbitReviewsPaused({
        checks: [
          {
            check_runs: [
              {
                id: 1,
                name: 'CodeRabbit',
                app: { slug: 'coderabbitai' },
                completed_at: '2026-12-24T01:00:00Z',
                output: { title: 'Review paused' }
              }
            ]
          }
        ],
        comments: [
          {
            id: 2,
            created_at: '2026-12-24T02:00:00Z',
            user: { login: 'lejio' },
            permission: 'admin',
            body: '@coderabbitai resume please'
          }
        ]
      })
    ).toBe(false)
  })

  it('ignores a pause title from another app', () => {
    expect(
      checkIndicatesPausedReview({
        name: 'CodeRabbit',
        app: { slug: 'other-app' },
        output: { title: 'Review paused' }
      })
    ).toBe(false)
  })
})
