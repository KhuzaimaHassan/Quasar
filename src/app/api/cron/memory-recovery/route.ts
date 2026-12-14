import { timingSafeEqual } from 'node:crypto'
import { NextResponse } from 'next/server'
import { claimStaleMemoryExtractionJobs, failExhaustedMemoryExtractionJobs } from '@/lib/chat-generation-store'
import { processMemoryExtractionJob } from '@/lib/memory-job'

export const maxDuration = 60

function hasValidCronSecret(request: Request, secret: string) {
  const supplied = request.headers.get('authorization')?.replace(/^Bearer\s+/i, '') ?? ''
  const expectedBytes = Buffer.from(secret)
  const suppliedBytes = Buffer.from(supplied)
  return expectedBytes.length > 0 && expectedBytes.length === suppliedBytes.length && timingSafeEqual(expectedBytes, suppliedBytes)
}

export async function GET(request: Request) {
  const secret = process.env.CRON_SECRET
  if (!secret) return NextResponse.json({ error: 'Cron recovery is not configured.' }, { status: 503 })
  if (!hasValidCronSecret(request, secret)) return NextResponse.json({ error: 'Unauthorized.' }, { status: 401 })

  const olderThan = new Date(Date.now() - 15 * 60 * 1000)
  try {
    const exhausted = await failExhaustedMemoryExtractionJobs(olderThan, 5)
    const jobs = await claimStaleMemoryExtractionJobs({ olderThan, limit: 1, maxRecoveryAttempts: 5 })
    const results = []
    for (const job of jobs) results.push(await processMemoryExtractionJob({ ...job, triggerType: 'scheduled_recovery' }))

    return NextResponse.json({
      claimed: jobs.length,
      completed: results.filter(result => result.status === 'completed').length,
      failed: results.filter(result => result.status === 'failed' || result.status === 'outcome-update-failed').length,
      exhausted: Number(exhausted),
    })
  } catch (error) {
    console.error('[MEMORY_RECOVERY_CRON_ERROR]', { type: error instanceof Error ? error.name : 'UnknownError' })
    return NextResponse.json({ error: 'Memory recovery failed.' }, { status: 500 })
  }
}
