import { Link, createFileRoute, useParams } from '@tanstack/react-router'
import { useQuery } from 'convex/react'
import { ConvexError } from 'convex/values'
import { useTranslation } from 'react-i18next'
import { Tent } from 'lucide-react'
import * as React from 'react'
import { api } from '~/../convex/_generated/api'
import { getProgramStatus } from '~/../convex/lib/programStatus'
import { useEnrollProgram } from '~/hooks/use-enroll-program'
import { formatCurrency, formatDate } from '~/lib/locale'
import { PageHeader } from '~/components/page-header'
import { RouteError } from '~/components/route-error'
import { Button } from '~/components/ui/button'
import { Badge } from '~/components/ui/badge'
import { Card, CardContent, CardHeader, CardTitle } from '~/components/ui/card'
import { RichTextEditor } from '~/components/custom/richtext-editor'
import { ProgramLinksList } from '~/components/extracurricular/program-links-list'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '~/components/ui/dialog'
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from '~/components/ui/empty'
import type { ErrorComponentProps } from '@tanstack/react-router'
import type { Id } from '~/../convex/_generated/dataModel'

export const Route = createFileRoute(
  '/_authenticated/_student/my-extracurricular-programs_/$id',
)({
  component: MyExtracurricularProgramDetailPage,
  errorComponent: ProgramDetailError,
  staticData: {
    crumbs: [
      {
        label: 'extracurricular.title',
        path: '/my-extracurricular-programs',
      },
      { label: 'common.view' },
    ],
  },
})

// getProgramDetail throws ConvexError only when the student is not eligible.
function ProgramDetailError(props: ErrorComponentProps) {
  const { t } = useTranslation()

  if (!(props.error instanceof ConvexError)) {
    return <RouteError {...props} />
  }

  return (
    <div className="space-y-4">
      <PageHeader icon={Tent} title={t('extracurricular.title')} />
      <Empty>
        <EmptyHeader>
          <EmptyTitle>{t('extracurricular.notEligibleTitle')}</EmptyTitle>
          <EmptyDescription>
            {t('extracurricular.notEligibleDescription')}
          </EmptyDescription>
        </EmptyHeader>
        <EmptyContent>
          <Button
            nativeButton={false}
            render={<Link to="/my-extracurricular-programs" />}
          >
            {t('extracurricular.backToPrograms')}
          </Button>
        </EmptyContent>
      </Empty>
    </div>
  )
}

function MyExtracurricularProgramDetailPage() {
  const { t } = useTranslation()
  const { id } = useParams({
    from: '/_authenticated/_student/my-extracurricular-programs_/$id',
  })
  const [showFeeDialog, setShowFeeDialog] = React.useState(false)

  const program = useQuery(api.extracurricularPrograms.getProgramDetail, {
    programId: id as Id<'extracurricularPrograms'>,
  })

  const { handleEnroll, handleUnenroll, isSubmitting } = useEnrollProgram({
    programId: id as Id<'extracurricularPrograms'>,
    onEnrolled: () => {
      if (program?.feeRequired) {
        setShowFeeDialog(true)
      }
    },
  })

  if (!program) {
    return <div>{t('common.loading')}</div>
  }

  const today = new Date().toISOString().split('T')[0]
  const status = getProgramStatus(program.dateStart, program.dateEnd, today)

  return (
    <>
      <div className="space-y-4">
        <PageHeader icon={Tent} title={program.title} />

        <div className="grid gap-4 grid-cols-1 md:grid-cols-3">
          <div className="space-y-4">
            <Card>
              <CardHeader>
                <CardTitle>{t('common.information')}</CardTitle>
              </CardHeader>
              <CardContent className="space-y-2 grow">
                <div>
                  <p className="text-sm text-muted-foreground">
                    {t('extracurricular.status')}
                  </p>
                  <Badge
                    variant={
                      status === 'active'
                        ? 'default'
                        : status === 'upcoming'
                          ? 'secondary'
                          : 'outline'
                    }
                  >
                    {t(`extracurricular.status.${status}`)}
                  </Badge>
                </div>
                <div className="grid grid-cols-2 gap-4">
                  <div>
                    <p className="text-sm text-muted-foreground">
                      {t('extracurricular.dateStart')}
                    </p>
                    <p>{formatDate(program.dateStart)}</p>
                  </div>
                  <div>
                    <p className="text-sm text-muted-foreground">
                      {t('extracurricular.dateEnd')}
                    </p>
                    <p>{formatDate(program.dateEnd)}</p>
                  </div>
                </div>
                <div>
                  <p className="text-sm text-muted-foreground">
                    {t('extracurricular.enrollmentExpireDate')}
                  </p>
                  <p>{formatDate(program.enrollmentExpireDate)}</p>
                </div>
              </CardContent>
            </Card>

            <Card className="flex flex-col justify-between">
              <CardHeader>
                <CardTitle className="flex items-center justify-between gap-4">
                  {t('common.enrollment')}
                  {program.userEnrolled && (
                    <Badge>{t('extracurricular.enrolled')}</Badge>
                  )}
                </CardTitle>
              </CardHeader>
              <CardContent className="space-y-4 grow">
                <div>
                  <p className="text-sm text-muted-foreground">
                    {t('extracurricular.fee')}
                  </p>
                  <p className="text-lg font-semibold">
                    {program.feeRequired
                      ? formatCurrency(program.feeAmount || 0)
                      : t('extracurricular.free')}
                  </p>
                </div>

                <div className="pt-2">
                  {program.userEnrolled ? (
                    <Button
                      onClick={handleUnenroll}
                      disabled={isSubmitting}
                      variant="outline"
                      className="w-full"
                    >
                      {t('extracurricular.unenroll')}
                    </Button>
                  ) : today > program.enrollmentExpireDate ? (
                    <Button disabled variant="outline" className="w-full">
                      {t('extracurricular.enrollmentClosed')}
                    </Button>
                  ) : program.maxCapacity &&
                    program.enrollmentCount >= program.maxCapacity ? (
                    <Button disabled variant="outline" className="w-full">
                      {t('extracurricular.capacityReached')}
                    </Button>
                  ) : (
                    <Button
                      onClick={handleEnroll}
                      disabled={isSubmitting}
                      className="w-full"
                    >
                      {t('extracurricular.enroll')}
                    </Button>
                  )}
                </div>

                <ProgramLinksList
                  links={program.links}
                  userEnrolled={program.userEnrolled}
                />
              </CardContent>
            </Card>
          </div>
          <Card className="md:col-span-2">
            <CardHeader>
              <CardTitle>{t('extracurricular.details')}</CardTitle>
            </CardHeader>
            <CardContent>
              <RichTextEditor
                value={program.details}
                onChange={() => {}}
                editable={false}
                mode="advance"
              />
            </CardContent>
          </Card>
        </div>
      </div>

      <Dialog open={showFeeDialog} onOpenChange={setShowFeeDialog}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t('extracurricular.feeDialogTitle')}</DialogTitle>
            <DialogDescription>
              {t('extracurricular.feeDialogDescription')}
            </DialogDescription>
          </DialogHeader>
          <ProgramLinksList links={program.links} userEnrolled={true} />
          <DialogFooter>
            <Button onClick={() => setShowFeeDialog(false)}>
              {t('common.gotIt')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
