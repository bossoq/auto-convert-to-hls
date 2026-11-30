import { PrismaClient } from '@prisma/client'

// One client for the whole process. Every PrismaClient owns its own query
// engine and connection pool, so creating one per module/call multiplies both.
export const prisma = new PrismaClient()
