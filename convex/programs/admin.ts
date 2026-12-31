import { ConvexError, v } from 'convex/values'
import { mutation, query } from '../_generated/server'
import {
  assertCanManageProgram,
  assertValidCatechist,
  assertValidStudent,
  checkProgramEligibility,
  getEffectivePermissions,
  requireActiveAcademicYear,
  requireCatechistId,
  requireRequester,
} from '../lib/authz'
import { EXTRACURRICULAR_ERRORS } from '../lib/errors'
import { getProgramStatus } from '../lib/programStatus'
import { internal } from '../_generated/api'
import type { Id } from '../_generated/dataModel'

export const listPrograms = query({
  args: {
    academicYearId: v.id('academicYears'),
    search: v.optional(v.string()),
    branch: v.optional(v.id('branches')),
    target: v.optional(
      v.union(v.literal('catechist'), v.literal('student'), v.literal('all')),
    ),
    status: v.optional(
      v.union(v.literal('upcoming'), v.literal('active'), v.literal('past')),
    ),
    hasFee: v.optional(v.boolean()),
    sortBy: v.optional(
      v.union(v.literal('title'), v.literal('dateStart'), v.literal('count')),
    ),
    sortOrder: v.optional(v.union(v.literal('asc'), v.literal('desc'))),
  },
  handler: async (ctx, args) => {
    await assertValidCatechist(ctx)

    // Get all programs for this academic year
    let programs = await ctx.db
      .query('extracurricularPrograms')
      .withIndex('by_academic_year_id', (q) =>
        q.eq('academicYearId', args.academicYearId),
      )
      .collect()

    programs = programs.filter((p) => !p.isDeleted)

    // Filter by search
    if (args.search) {
      const searchLower = args.search.toLowerCase()
      programs = programs.filter((p) =>
        p.title.toLowerCase().includes(searchLower),
      )
    }

    // Filter by branch
    if (args.branch !== undefined) {
      programs = programs.filter((p) => p.branches.includes(args.branch!))
    }

    // Filter by target
    if (args.target) {
      programs = programs.filter(
        (p) => p.target === args.target || p.target === 'all',
      )
    }

    // Filter by status
    if (args.status) {
      // Accepted staleness: cached status filter may lag a day boundary until the next write.
      // eslint-disable-next-line @convex-dev/no-time-or-random-in-queries
      const today = new Date().toISOString().split('T')[0]
      programs = programs.filter(
        (p) => getProgramStatus(p.dateStart, p.dateEnd, today) === args.status,
      )
    }

    // Filter by has_fee
    if (args.hasFee !== undefined) {
      programs = programs.filter((p) => p.feeRequired === args.hasFee)
    }

    // Sort
    const sortBy = args.sortBy || 'dateStart'
    const sortOrder = args.sortOrder || 'asc'
    const isAsc = sortOrder === 'asc'

    if (sortBy === 'title') {
      programs.sort((a, b) =>
        isAsc ? a.title.localeCompare(b.title) : b.title.localeCompare(a.title),
      )
    } else if (sortBy === 'dateStart') {
      programs.sort((a, b) =>
        isAsc
          ? a.dateStart.localeCompare(b.dateStart)
          : b.dateStart.localeCompare(a.dateStart),
      )
    }

    // Get enrollment counts
    const results = await Promise.all(
      programs.map(async (p) => {
        const enrollments = await ctx.db
          .query('extracurricularEnrollments')
          .withIndex('by_program_id', (q) => q.eq('programId', p._id))
          .collect()
        const enrollmentCount = enrollments.filter((e) => !e.isDeleted).length

        return {
          ...p,
          enrollmentCount,
        }
      }),
    )

    // Sort by enrollment count if requested
    if (sortBy === 'count') {
      results.sort((a, b) =>
        isAsc
          ? a.enrollmentCount - b.enrollmentCount
          : b.enrollmentCount - a.enrollmentCount,
      )
    }

    return results
  },
})

export const getProgramDetail = query({
  args: {
    programId: v.id('extracurricularPrograms'),
  },
  handler: async (ctx, args) => {
    const me = await requireRequester(ctx)
    const requesterId = me.accountType === 'catechist' ? me.requesterId : null
    const studentRequesterId =
      me.accountType === 'student' ? me.requesterId : null
    const program = await ctx.db.get('extracurricularPrograms', args.programId)
    if (!program || program.isDeleted) {
      throw new Error(EXTRACURRICULAR_ERRORS.NOT_FOUND)
    }

    // Get enrollment count
    const enrollments = await ctx.db
      .query('extracurricularEnrollments')
      .withIndex('by_program_id', (q) => q.eq('programId', args.programId))
      .collect()
    const enrollmentCount = enrollments.filter((e) => !e.isDeleted).length

    // Check user's enrollment status if provided
    let userEnrolled = false
    let userTokenIdentifier: string | null = null

    if (requesterId) {
      const catechist = await assertValidCatechist(ctx)
      userTokenIdentifier = catechist.tokenIdentifier || String(catechist._id)

      userEnrolled = enrollments.some(
        (e) => !e.isDeleted && e.tokenIdentifier === userTokenIdentifier,
      )

      // Valid catechist can view details of non-deleted program
    } else if (studentRequesterId) {
      const student = await assertValidStudent(ctx)
      userTokenIdentifier = student.tokenIdentifier || String(student._id)

      userEnrolled = enrollments.some(
        (e) => !e.isDeleted && e.tokenIdentifier === userTokenIdentifier,
      )

      // Check eligibility for student
      const eligibility = await checkProgramEligibility(
        ctx,
        { catechist: null, student },
        program,
      )
      if (!eligibility.eligible) {
        // ConvexError: production hides plain Error messages from the client,
        // and the student page needs to tell this apart from a real failure.
        throw new ConvexError(
          eligibility.reason || EXTRACURRICULAR_ERRORS.UNAUTHORIZED,
        )
      }
    }

    // Build parallel hydrated participant roster for admin view
    let roster: Array<{
      _id: Id<'extracurricularEnrollments'>
      createdAt: number
      isPaid: boolean
      participantName: string
      participantType: 'student' | 'catechist'
      code: string
    }> = []

    if (requesterId) {
      const activeEnrollments = enrollments.filter((e) => !e.isDeleted)
      roster = await Promise.all(
        activeEnrollments.map(async (e) => {
          let participantName = 'Unknown'
          let participantType: 'student' | 'catechist' = 'student'
          let code = ''

          // Check catechist by tokenIdentifier first
          const catechist = await ctx.db
            .query('catechists')
            .withIndex('by_token_identifier', (q) =>
              q.eq('tokenIdentifier', e.tokenIdentifier),
            )
            .first()

          if (catechist && !catechist.isDeleted) {
            participantName = catechist.fullName
            participantType = 'catechist'
            code = catechist.memberId
          } else {
            // Check student by tokenIdentifier
            const student = await ctx.db
              .query('students')
              .withIndex('by_token_identifier', (q) =>
                q.eq('tokenIdentifier', e.tokenIdentifier),
              )
              .first()

            if (student && !student.isDeleted) {
              participantName = student.fullName
              participantType = 'student'
              code = student.studentCode
            }
          }

          return {
            _id: e._id,
            createdAt: e.createdAt,
            isPaid: e.isPaid ?? false,
            participantName,
            participantType,
            code,
          }
        }),
      )
    }

    return {
      ...program,
      enrollmentCount,
      userEnrolled,
      userTokenIdentifier,
      roster,
    }
  },
})

export const createProgram = mutation({
  args: {
    title: v.string(),
    details: v.string(),
    target: v.union(
      v.literal('catechist'),
      v.literal('student'),
      v.literal('all'),
    ),
    branches: v.array(v.id('branches')),
    inChargeCatechists: v.optional(v.array(v.id('catechists'))),
    dateStart: v.string(),
    dateEnd: v.string(),
    enrollmentExpireDate: v.string(),
    feeRequired: v.boolean(),
    feeAmount: v.optional(v.number()),
    maxCapacity: v.optional(v.number()),
    links: v.optional(
      v.array(
        v.object({
          type: v.union(v.literal('social'), v.literal('im')),
          label: v.string(),
          url: v.string(),
          forEnrolledOnly: v.boolean(),
        }),
      ),
    ),
  },
  handler: async (ctx, args) => {
    const requesterId = await requireCatechistId(ctx)
    await assertValidCatechist(ctx)

    // Get active academic year
    const academicYearId = await requireActiveAcademicYear(
      ctx,
      EXTRACURRICULAR_ERRORS.INACTIVE_ACADEMIC_YEAR,
    )

    // Check permission — admin, board member, or branch head of the active year
    const perms = await getEffectivePermissions(ctx, academicYearId)
    if (!perms.isAdmin && !perms.isBoardMember) {
      const isBranchHead =
        perms.branchHeadOf.length > 0 &&
        (args.branches.length === 0 ||
          args.branches.some((b) => perms.branchHeadOf.includes(b)))
      if (!isBranchHead) {
        throw new Error(EXTRACURRICULAR_ERRORS.UNAUTHORIZED)
      }
    }

    // Validate dates
    if (args.dateStart > args.dateEnd) {
      throw new Error(EXTRACURRICULAR_ERRORS.INVALID_DATE_RANGE)
    }
    if (args.enrollmentExpireDate > args.dateEnd) {
      throw new Error(EXTRACURRICULAR_ERRORS.INVALID_ENROLLMENT_DATE)
    }

    const calendarEventId = await ctx.runMutation(
      internal.calendarEvents.internalSyncProgramCalendarEvent,
      {
        academicYearId,
        dateStart: args.dateStart,
        dateEnd: args.dateEnd,
        title: args.title,
        details: args.details,
        branches: args.branches,
        requesterId: requesterId,
      },
    )

    return await ctx.db.insert('extracurricularPrograms', {
      academicYearId,
      title: args.title,
      details: args.details,
      target: args.target,
      branches: args.branches,
      inChargeCatechists: args.inChargeCatechists ?? [],
      dateStart: args.dateStart,
      dateEnd: args.dateEnd,
      enrollmentExpireDate: args.enrollmentExpireDate,
      feeRequired: args.feeRequired,
      feeAmount: args.feeAmount,
      maxCapacity: args.maxCapacity,
      links: args.links,
      createdBy: requesterId,
      createdAt: Date.now(),
      calendarEventId,
      isDeleted: false,
    })
  },
})

export const updateProgram = mutation({
  args: {
    programId: v.id('extracurricularPrograms'),
    title: v.optional(v.string()),
    details: v.optional(v.string()),
    target: v.optional(
      v.union(v.literal('catechist'), v.literal('student'), v.literal('all')),
    ),
    branches: v.optional(v.array(v.id('branches'))),
    inChargeCatechists: v.optional(v.array(v.id('catechists'))),
    dateStart: v.optional(v.string()),
    dateEnd: v.optional(v.string()),
    enrollmentExpireDate: v.optional(v.string()),
    feeRequired: v.optional(v.boolean()),
    feeAmount: v.optional(v.number()),
    maxCapacity: v.optional(v.number()),
    links: v.optional(
      v.array(
        v.object({
          type: v.union(v.literal('social'), v.literal('im')),
          label: v.string(),
          url: v.string(),
          forEnrolledOnly: v.boolean(),
        }),
      ),
    ),
  },
  handler: async (ctx, args) => {
    const requesterId = await requireCatechistId(ctx)
    await assertValidCatechist(ctx)

    const program = await ctx.db.get('extracurricularPrograms', args.programId)
    if (!program || program.isDeleted) {
      throw new Error(EXTRACURRICULAR_ERRORS.NOT_FOUND)
    }

    await assertCanManageProgram(ctx, program)

    // Check active academic year
    const academicYear = await ctx.db.get(
      'academicYears',
      program.academicYearId,
    )
    if (!academicYear || !academicYear.isActive) {
      throw new Error(EXTRACURRICULAR_ERRORS.INACTIVE_ACADEMIC_YEAR)
    }

    // Validate date constraints if updating dates
    const dateStart = args.dateStart || program.dateStart
    const dateEnd = args.dateEnd || program.dateEnd
    const enrollmentExpireDate =
      args.enrollmentExpireDate || program.enrollmentExpireDate

    if (args.dateStart) {
      const today = new Date().toISOString().split('T')[0]
      if (args.dateStart < today) {
        throw new Error(EXTRACURRICULAR_ERRORS.PAST_START_DATE)
      }
    }

    if (dateStart > dateEnd) {
      throw new Error(EXTRACURRICULAR_ERRORS.INVALID_DATE_RANGE)
    }
    if (enrollmentExpireDate > dateEnd) {
      throw new Error(EXTRACURRICULAR_ERRORS.INVALID_ENROLLMENT_DATE)
    }

    // Check capacity constraint
    if (args.maxCapacity !== undefined) {
      const enrollments = await ctx.db
        .query('extracurricularEnrollments')
        .withIndex('by_program_id', (q) => q.eq('programId', args.programId))
        .collect()
      const enrollmentCount = enrollments.filter((e) => !e.isDeleted).length

      if (args.maxCapacity < enrollmentCount) {
        throw new Error(EXTRACURRICULAR_ERRORS.CAPACITY_BELOW_ENROLLED)
      }
    }

    const title = args.title !== undefined ? args.title : program.title
    const details = args.details !== undefined ? args.details : program.details
    const branches =
      args.branches !== undefined ? args.branches : program.branches

    const calendarEventId = await ctx.runMutation(
      internal.calendarEvents.internalSyncProgramCalendarEvent,
      {
        existingCalendarEventId: program.calendarEventId,
        academicYearId: program.academicYearId,
        dateStart,
        dateEnd,
        title,
        details,
        branches,
        requesterId: requesterId,
      },
    )

    const patch: Record<string, unknown> = {}
    if (args.title !== undefined) patch.title = args.title
    if (args.details !== undefined) patch.details = args.details
    if (args.target !== undefined) patch.target = args.target
    if (args.branches !== undefined) patch.branches = args.branches
    if (args.inChargeCatechists !== undefined)
      patch.inChargeCatechists = args.inChargeCatechists
    if (args.dateStart !== undefined) patch.dateStart = args.dateStart
    if (args.dateEnd !== undefined) patch.dateEnd = args.dateEnd
    if (args.enrollmentExpireDate !== undefined)
      patch.enrollmentExpireDate = args.enrollmentExpireDate
    if (args.feeRequired !== undefined) patch.feeRequired = args.feeRequired
    if (args.feeAmount !== undefined) patch.feeAmount = args.feeAmount
    if (args.maxCapacity !== undefined) patch.maxCapacity = args.maxCapacity
    if (args.links !== undefined) patch.links = args.links
    patch.calendarEventId = calendarEventId

    await ctx.db.patch('extracurricularPrograms', args.programId, patch)
  },
})

export const deleteProgram = mutation({
  args: {
    programId: v.id('extracurricularPrograms'),
  },
  handler: async (ctx, args) => {
    const requesterId = await requireCatechistId(ctx)
    await assertValidCatechist(ctx)

    const program = await ctx.db.get('extracurricularPrograms', args.programId)
    if (!program || program.isDeleted) {
      throw new Error(EXTRACURRICULAR_ERRORS.NOT_FOUND)
    }

    await assertCanManageProgram(ctx, program)

    // Check active academic year
    const academicYear = await ctx.db.get(
      'academicYears',
      program.academicYearId,
    )
    if (!academicYear || !academicYear.isActive) {
      throw new Error(EXTRACURRICULAR_ERRORS.INACTIVE_ACADEMIC_YEAR)
    }

    // Soft delete
    await ctx.db.patch('extracurricularPrograms', args.programId, {
      isDeleted: true,
    })

    if (program.calendarEventId) {
      await ctx.runMutation(
        internal.calendarEvents.internalDeleteProgramCalendarEvent,
        {
          calendarEventId: program.calendarEventId,
          requesterId: requesterId,
        },
      )
    }
  },
})
