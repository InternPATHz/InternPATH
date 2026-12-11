import { CORRELATION_HEADER, CurrentUser, JwtAuthGuard, type JwtClaims, Roles, RolesGuard } from '@internpath/common';
import { Body, Controller, Get, Header, Headers, HttpCode, Param, ParseUUIDPipe, Post, Query, UseGuards } from '@nestjs/common';
import { AdminJobsQueryDto, RemoveJobDto } from './admin-jobs.dto';
import { AdminJobsService } from './admin-jobs.service';

@Controller('admin/jobs')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('PLATFORM_ADMIN')
export class AdminJobsController {
  constructor(private readonly jobs: AdminJobsService) {}

  @Get()
  @Header('Cache-Control', 'private, no-store')
  list(@Query() query: AdminJobsQueryDto) {
    return this.jobs.list(query);
  }

  /**
   * Admin ลบประกาศที่ไม่เหมาะสมโดยตรง (trust model หลังข้อติของอาจารย์ 2026-12-11 — ไม่มีการระงับบริษัท
   * Admin จำกัดความเสียหายด้วยธง UNDER_REVIEW + ลบประกาศรายตัว)
   */
  @Post(':id/actions/remove')
  @HttpCode(204)
  async remove(
    @CurrentUser() user: JwtClaims,
    @Param('id', new ParseUUIDPipe({ version: '4' })) id: string,
    @Body() body: RemoveJobDto,
    @Headers(CORRELATION_HEADER) correlationId?: string,
  ): Promise<void> {
    await this.jobs.remove(user.sub, id, body.reason, correlationId);
  }
}
