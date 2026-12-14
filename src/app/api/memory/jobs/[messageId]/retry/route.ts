import { auth } from '@clerk/nextjs/server'
import { after, NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { claimManualMemoryExtractionRetry } from '@/lib/chat-generation-store'
import { processMemoryExtractionJob } from '@/lib/memory-job'

export async function POST(_request: Request, context: { params: Promise<{ messageId: string }> }) {
  try {
    const { userId: clerkId } = await auth()
    if (!clerkId) return new NextResponse('Unauthorized', { status: 401 })
    const user = await db.user.findUnique({ where: { clerkId }, select: { id: true } })
    if (!user) return new NextResponse('User not found', { status: 404 })
    const { messageId } = await context.params
    const job = await claimManualMemoryExtractionRetry(user.id, messageId)
    if (!job) return NextResponse.json({ error: 'This extraction cannot be retried.' }, { status: 409 })

    after(async () => {
      try {
        await processMemoryExtractionJob({ ...job, triggerType: 'manual_retry' })
      } catch (error) {
        console.error('[MEMORY_MANUAL_RETRY_FAILED]', error instanceof Error ? error.name : 'UnknownError')
      }
    })
    return NextResponse.json({ accepted: true }, { status: 202 })
  } catch (error) {
    console.error('[MEMORY_JOB_RETRY]', error instanceof Error ? error.name : 'UnknownError')
    return new NextResponse('Internal Error', { status: 500 })
  }
}
