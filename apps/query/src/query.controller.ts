import {
  BadRequestException,
  Controller,
  Get,
  Inject,
  Param,
  Query,
  Req,
  UseGuards,
} from "@nestjs/common";
import { TenantAuthGuard, type AuthenticatedRequest } from "./auth.guard";
import { QueryService } from "./query.service";
import { QUERY_SERVICE } from "./tokens";

@Controller()
export class QueryController {
  constructor(@Inject(QUERY_SERVICE) private readonly queryService: QueryService) {}

  @Get("/health")
  health() {
    return { status: "ok", service: "query" };
  }

  @UseGuards(TenantAuthGuard)
  @Get("/v1/traces")
  async listTraces(
    @Req() req: AuthenticatedRequest,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("status") status?: string,
    @Query("model") model?: string,
    @Query("limit") limitRaw?: string,
    @Query("cursor") cursor?: string,
  ) {
    const tenantId = req.auth!.tenantId;
    let parsedStatus: "ok" | "error" | "unset" | undefined;
    if (status !== undefined && status !== "") {
      if (status !== "ok" && status !== "error" && status !== "unset") {
        throw new BadRequestException("status must be one of: ok, error, unset");
      }
      parsedStatus = status;
    }

    const limit = limitRaw ? Number(limitRaw) : 50;
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
      throw new BadRequestException("limit must be an integer between 1 and 200");
    }

    return this.queryService.listTraces({
      tenantId,
      from,
      to,
      status: parsedStatus,
      model: model?.trim() || undefined,
      limit,
      cursor: cursor?.trim() || undefined,
    });
  }

  @UseGuards(TenantAuthGuard)
  @Get("/v1/traces/:id")
  async getTrace(@Req() req: AuthenticatedRequest, @Param("id") traceId: string) {
    return this.queryService.getTraceSpans(req.auth!.tenantId, traceId);
  }

  @UseGuards(TenantAuthGuard)
  @Get("/v1/cost")
  async getCost(
    @Req() req: AuthenticatedRequest,
    @Query("group_by") groupByRaw?: string,
    @Query("from") from?: string,
    @Query("to") to?: string,
  ) {
    const groupBy = groupByRaw ?? "trace";
    if (groupBy !== "trace" && groupBy !== "tenant") {
      throw new BadRequestException("group_by must be 'trace' or 'tenant'");
    }
    return this.queryService.getCostSummary(req.auth!.tenantId, groupBy, from, to);
  }
}
