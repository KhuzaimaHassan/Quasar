import { auth } from '@clerk/nextjs/server'
import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { getOwnedMemorySource } from '@/lib/memory-source'

export async function GET(_request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const { userId: clerkId } = await auth()
    if (!clerkId) return new NextResponse('Unauthorized', { status: 401 })
    const user = await db.user.findUnique({ where: { clerkId }, select: { id: true } })
    if (!user) return new NextResponse('User not found', { status: 404 })
    const { id } = await context.params
    const source = await getOwnedMemorySource(id, user.id)
    if (!source) return new NextResponse('Source not found', { status: 404 })
    return NextResponse.json(source, { headers: { 'Cache-Control': 'private, no-store' } })
  } catch (error) {
    console.error('[MEMORY_SOURCE_GET]', error instanceof Error ? error.name : 'UnknownError')
    return new NextResponse('Internal Error', { status: 500 })
  }
}
