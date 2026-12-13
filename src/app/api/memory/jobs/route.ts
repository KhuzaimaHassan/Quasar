import { auth } from '@clerk/nextjs/server'
import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { listMemoryExtractionJobs } from '@/lib/chat-generation-store'

export async function GET() {
  try {
    const { userId: clerkId } = await auth()
    if (!clerkId) return new NextResponse('Unauthorized', { status: 401 })
    const user = await db.user.findUnique({ where: { clerkId }, select: { id: true } })
    if (!user) return new NextResponse('User not found', { status: 404 })
    return NextResponse.json(await listMemoryExtractionJobs(user.id))
  } catch (error) {
    console.error('[MEMORY_JOBS_GET]', error instanceof Error ? error.name : 'UnknownError')
    return new NextResponse('Internal Error', { status: 500 })
  }
}
