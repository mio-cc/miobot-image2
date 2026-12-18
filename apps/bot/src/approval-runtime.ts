import {
  ApprovalBroker,
  parseApprovalReply,
  renderApprovalPrompt,
  type ApprovalDecision,
  type ApprovalRequest,
  type ApprovalState,
} from '../../../packages/orchestration/src/index.js';
import type { StructuredLogger } from '../../../packages/logger/src/index.js';

export interface ApprovalSendResult {
  success: boolean;
  messageId?: number | string;
  uncertain?: boolean;
  error?: string;
}

export interface ApprovalRuntimeOptions {
  broker?: ApprovalBroker;
  adminQqIds: () => string[];
  ownerQqIds?: () => string[];
  allowGroupReply: () => boolean;
  allowedGroupIds?: () => string[];
  sendPrivate: (qq: string, text: string) => Promise<ApprovalSendResult>;
  sendGroup?: (groupId: string, text: string) => Promise<ApprovalSendResult>;
  logger?: StructuredLogger;
  initialApprovals?: ApprovalRequest[];
  persist?: (approvals: ApprovalRequest[]) => void;
  maxPendingPerUser?: number | (() => number);
  maxPendingGlobal?: number | (() => number);
  resendIntervalMs?: number | (() => number);
  maxResend?: number | (() => number);
  /** 仅用于重启恢复：没有内存 waiter 的审批进入终态时通知 JobRecovery。 */
  onDecision?: (approval: ApprovalRequest) => void;
  audit?: (record: Record<string, unknown>) => void;
}

export interface ApprovalRequestInput {
  requestId: string;
  jobId: string;
  stepId?: string;
  capability: string;
  riskLevel: 'low' | 'medium' | 'high' | 'critical';
  requesterQq: string;
  groupId?: string;
  payload: unknown;
  summary?: string;
  quorum?: 'any' | 'all' | 'owner';
  ttlMs?: number;
  maskArgs?: boolean;
  onCreated?: (approval: ApprovalRequest) => void;
}

export interface ApprovalOutcome {
  status: ApprovalState | 'failed';
  approval?: ApprovalRequest;
  error?: string;
}

export class ApprovalRuntime {
  private readonly broker: ApprovalBroker;
  private readonly recentFeedback = new Map<string, number>();
  private readonly feedbackDedupeWindowMs = 15000;
  private readonly waiters = new Map<string, {
    resolve: (outcome: ApprovalOutcome) => void;
    timer: ReturnType<typeof setTimeout>;
    resendTimer?: ReturnType<typeof setTimeout>;
    resendCount: number;
  }>();
  private readonly proposalResendTimers = new Map<string, { timer: ReturnType<typeof setTimeout>; count: number }>();

  constructor(private readonly options: ApprovalRuntimeOptions) {
    this.broker = options.broker || new ApprovalBroker();
    if (options.initialApprovals?.length) this.broker.restore(options.initialApprovals);
  }

  getBroker(): ApprovalBroker {
    return this.broker;
  }

  async request(input: ApprovalRequestInput): Promise<ApprovalOutcome> {
    const admins = Array.from(new Set(this.options.adminQqIds().map(String).filter(Boolean)));
    const owners = Array.from(new Set((this.options.ownerQqIds?.() || []).map(String).filter(Boolean)));
    const eligibleAdmins = admins.filter((qq) => qq !== input.requesterQq);
    const eligibleOwners = owners.filter((qq) => qq !== input.requesterQq);
    const quorum = input.quorum || 'any';
    if (quorum === 'owner' ? !eligibleOwners.length : !eligibleAdmins.length) {
      return { status: 'failed', error: quorum === 'owner' ? 'approval_owner_unavailable' : 'approval_admin_unavailable' };
    }
    this.broker.expire();
    this.persist();
    const pending = this.broker.list('pending');
    const maxGlobal = Math.max(1, Number(typeof this.options.maxPendingGlobal === 'function' ? this.options.maxPendingGlobal() : this.options.maxPendingGlobal) || 50);
    const maxPerUser = Math.max(1, Number(typeof this.options.maxPendingPerUser === 'function' ? this.options.maxPendingPerUser() : this.options.maxPendingPerUser) || 3);
    if (pending.length >= maxGlobal) return { status: 'failed', error: 'approval_queue_full_global' };
    if (pending.filter((item) => item.requesterQq === input.requesterQq).length >= maxPerUser) return { status: 'failed', error: 'approval_queue_full_user' };
    const approval = this.broker.create({
      requestId: input.requestId,
      jobId: input.jobId,
      stepId: input.stepId,
      payload: input.payload,
      capability: input.capability,
      riskLevel: input.riskLevel,
      requesterQq: input.requesterQq,
      groupId: input.groupId,
      adminQqIds: eligibleAdmins,
      ownerQqIds: eligibleOwners,
      quorum,
      ttlMs: input.ttlMs,
    });
    this.audit('approval.created', approval);
    try { input.onCreated?.(approval); } catch { /* job checkpoint must not block approval */ }
    this.persist();
    const outcome = new Promise<ApprovalOutcome>((resolve) => {
      const timer = setTimeout(() => {
        const currentWaiter = this.waiters.get(approval.approvalId);
        if (currentWaiter?.resendTimer) clearTimeout(currentWaiter.resendTimer);
        this.waiters.delete(approval.approvalId);
        this.broker.expire();
        this.persist();
        const expired = this.broker.get(approval.approvalId) || approval;
        this.audit('approval.expired', expired);
        resolve({ status: 'expired', approval: expired });
      }, Math.max(1000, Date.parse(approval.expiresAt) - Date.now()));
      this.waiters.set(approval.approvalId, { resolve, timer, resendCount: 0 });
    });
    const prompt = renderApprovalPrompt(approval, { summary: input.summary, maskArgs: input.maskArgs });
    const recipients = quorum === 'owner' ? eligibleOwners : eligibleAdmins;
    const deliveries = await Promise.allSettled(recipients.map((admin) => this.options.sendPrivate(admin, prompt)));
    const delivered = deliveries.some((item) => item.status === 'fulfilled' && (item.value.success || item.value.uncertain));
    if (!delivered) {
      const waiter = this.waiters.get(approval.approvalId);
      if (waiter) {
        clearTimeout(waiter.timer);

        if (waiter.resendTimer) clearTimeout(waiter.resendTimer);
        this.waiters.delete(approval.approvalId);
      }
      this.broker.cancel(approval.approvalId, 'approval_delivery_failed');
      this.persist();
      const failed = this.broker.get(approval.approvalId);
      if (failed) this.audit('approval.decided', failed, { reason: 'approval_delivery_failed' });
      return { status: 'failed', approval: failed, error: 'approval_delivery_failed' };
    }
    const resendIntervalMs = Math.max(0, Math.trunc(Number(typeof this.options.resendIntervalMs === 'function' ? this.options.resendIntervalMs() : this.options.resendIntervalMs) || 0));
    const maxResend = Math.max(0, Math.trunc(Number(typeof this.options.maxResend === 'function' ? this.options.maxResend() : this.options.maxResend) || 0));
    const waiter = this.waiters.get(approval.approvalId);
    if (waiter && resendIntervalMs > 0 && maxResend > 0 && recipients.length) {
      const scheduleResend = () => {
        if (!this.waiters.has(approval.approvalId)) return;
        waiter.resendTimer = setTimeout(() => {
          const current = this.broker.get(approval.approvalId);
          if (!current || current.status !== 'pending' || !this.waiters.has(approval.approvalId)) return;
          if (waiter.resendCount >= maxResend) return;
          waiter.resendCount += 1;
          const resendText = '审批提醒（重发 ' + waiter.resendCount + '/' + maxResend + '）\n' + prompt;
          void Promise.allSettled(recipients.map((admin) => this.options.sendPrivate(admin, resendText)))
            .finally(() => scheduleResend());
        }, resendIntervalMs);
        waiter.resendTimer.unref?.();
      };
      scheduleResend();
    }
    return outcome;
  }

  /**
   * Create and deliver an approval without waiting for the decision. AgentRuntime
   * checkpoints the returned pendingApproval and resumes the tool call after the
   * broker reaches a terminal state.
   */
  async propose(input: ApprovalRequestInput): Promise<ApprovalOutcome> {
    const admins = Array.from(new Set(this.options.adminQqIds().map(String).filter(Boolean)));
    const owners = Array.from(new Set((this.options.ownerQqIds?.() || []).map(String).filter(Boolean)));
    const eligibleAdmins = admins.filter((qq) => qq !== input.requesterQq);
    const eligibleOwners = owners.filter((qq) => qq !== input.requesterQq);
    const quorum = input.quorum || 'any';
    if (quorum === 'owner' ? !eligibleOwners.length : !eligibleAdmins.length) {
      return { status: 'failed', error: quorum === 'owner' ? 'approval_owner_unavailable' : 'approval_admin_unavailable' };
    }
    this.broker.expire();
    this.persist();
    const pending = this.broker.list('pending');
    const maxGlobal = Math.max(1, Number(typeof this.options.maxPendingGlobal === 'function' ? this.options.maxPendingGlobal() : this.options.maxPendingGlobal) || 50);
    const maxPerUser = Math.max(1, Number(typeof this.options.maxPendingPerUser === 'function' ? this.options.maxPendingPerUser() : this.options.maxPendingPerUser) || 3);
    if (pending.length >= maxGlobal) return { status: 'failed', error: 'approval_queue_full_global' };
    if (pending.filter((item) => item.requesterQq === input.requesterQq).length >= maxPerUser) return { status: 'failed', error: 'approval_queue_full_user' };
    const approval = this.broker.create({
      requestId: input.requestId,
      jobId: input.jobId,
      stepId: input.stepId,
      payload: input.payload,
      capability: input.capability,
      riskLevel: input.riskLevel,
      requesterQq: input.requesterQq,
      groupId: input.groupId,
      adminQqIds: eligibleAdmins,
      ownerQqIds: eligibleOwners,
      quorum,
      ttlMs: input.ttlMs,
    });
    this.audit('approval.created', approval);
    try { input.onCreated?.(approval); } catch { /* job checkpoint must not block approval */ }
    this.persist();
    const prompt = renderApprovalPrompt(approval, { summary: input.summary, maskArgs: input.maskArgs });
    const recipients = quorum === 'owner' ? eligibleOwners : eligibleAdmins;
    const deliveries = await Promise.allSettled(recipients.map((admin) => this.options.sendPrivate(admin, prompt)));
    const delivered = deliveries.some((item) => item.status === 'fulfilled' && (item.value.success || item.value.uncertain));
    if (!delivered) {
      this.broker.cancel(approval.approvalId, 'approval_delivery_failed');
      this.persist();
      const failed = this.broker.get(approval.approvalId);
      if (failed) this.audit('approval.decided', failed, { reason: 'approval_delivery_failed' });
      return { status: 'failed', approval: failed, error: 'approval_delivery_failed' };
    }
    this.scheduleProposalResend(approval, prompt, recipients);
    return { status: 'pending', approval: this.broker.get(approval.approvalId) || approval };
  }
  private scheduleProposalResend(approval: ApprovalRequest, prompt: string, recipients: string[]): void {
    const interval = Math.max(0, Math.trunc(Number(typeof this.options.resendIntervalMs === 'function' ? this.options.resendIntervalMs() : this.options.resendIntervalMs) || 0));
    const maxResend = Math.max(0, Math.trunc(Number(typeof this.options.maxResend === 'function' ? this.options.maxResend() : this.options.maxResend) || 0));
    if (interval <= 0 || maxResend <= 0 || !recipients.length) return;
    let count = 0;
    const arm = () => {
      const timer = setTimeout(() => {
        const current = this.broker.get(approval.approvalId);
        if (!current || current.status !== 'pending') {
          this.clearProposalResend(approval.approvalId);
          return;
        }
        if (count >= maxResend) {
          this.clearProposalResend(approval.approvalId);
          return;
        }
        count += 1;
        const resendText = '审批提醒（重发 ' + count + '/' + maxResend + '）\n' + prompt;
        void Promise.allSettled(recipients.map((admin) => this.options.sendPrivate(admin, resendText)))
          .finally(() => {
            if (this.broker.get(approval.approvalId)?.status === 'pending') arm();
            else this.clearProposalResend(approval.approvalId);
          });
        this.proposalResendTimers.set(approval.approvalId, { timer, count });
      }, interval);
      timer.unref?.();
      this.proposalResendTimers.set(approval.approvalId, { timer, count });
    };
    arm();
  }

  private clearProposalResend(approvalId: string): void {
    const entry = this.proposalResendTimers.get(String(approvalId));
    if (!entry) return;
    clearTimeout(entry.timer);
    this.proposalResendTimers.delete(String(approvalId));
  }
  private audit(type: string, approval: ApprovalRequest, extra: Record<string, unknown> = {}): void {
    try {
      this.options.audit?.({
        type,
        approvalId: approval.approvalId,
        requestId: approval.requestId,
        jobId: approval.jobId,
        capability: approval.capability,
        riskLevel: approval.riskLevel,
        decision: approval.status,
        actor: approval.decidedBy,
        data: {
          requesterQq: approval.requesterQq,
          groupId: approval.groupId,
          quorum: approval.quorum,
          stepId: approval.stepId,
          ...extra,
        },
      });
    } catch { /* audit must not affect approvals */ }
  }
  private persist(): void {
    try { this.options.persist?.(this.broker.snapshot()); } catch { /* persistence must never block approval */ }
  }

  /**
   * 审批回复被消费后仍要给真正相关的人一个结果，但错误反馈不能把审批内容
   * 透露给当前发消息的人。已知审批优先通知原请求者；只有在没有安全的原
   * 请求者时，才把不含审批详情的通用反馈发回当前管理员会话。
   */
  private async sendReplyFeedback(
    input: { text: string; userId: string | number; groupId?: string | number; chatType: 'group' | 'private' },
    approval: ApprovalRequest | undefined,
    reason: string,
    text: string,
    allowCurrentSessionFallback = false,
  ): Promise<void> {
    const requesterQq = String(approval?.requesterQq ?? '').trim();
    let channel: 'private' | 'group' | undefined;
    let target = '';
    if (requesterQq) {
      channel = 'private';
      target = requesterQq;
    } else if (allowCurrentSessionFallback) {
      const userId = String(input.userId ?? '').trim();
      const groupId = String(input.groupId ?? '').trim();
      if (input.chatType === 'private' && userId) {
        channel = 'private';
        target = userId;
      } else if (input.chatType === 'group' && groupId && this.options.sendGroup) {
        channel = 'group';
        target = groupId;
      }
    }
    if (!channel || !target) return;

    const now = Date.now();
    for (const [key, at] of this.recentFeedback) {
      if (now - at > this.feedbackDedupeWindowMs) this.recentFeedback.delete(key);
    }
    const approvalKey = String(approval?.approvalId || 'current-session');
    const key = `${approvalKey}|${reason}|${channel}|${target}`;
    if (this.recentFeedback.has(key)) return;
    this.recentFeedback.set(key, now);

    try {
      const result = channel === 'group'
        ? await this.options.sendGroup!(target, text)
        : await this.options.sendPrivate(target, text);
      // Napcat 的 uncertain 结果可能已经送达，不能因为回执不确定而重发。
      if (!result.success && !result.uncertain) this.recentFeedback.delete(key);
    } catch {
      // 反馈不能改变审批已被消费的结果；明确抛错时允许后续消息重试。
      this.recentFeedback.delete(key);
    }
  }

  private notifyDecision(approval: ApprovalRequest): void {
    if (approval.status === 'pending') return;
    this.clearProposalResend(approval.approvalId);
    try { this.options.onDecision?.(approval); } catch { /* recovery must not break approval handling */ }
  }

  pruneTerminal(retentionDays = 180, now = Date.now(), protectedApprovalIds: Iterable<string> = []): ApprovalRequest[] {
    const cutoff = now - Math.max(1, Math.trunc(Number(retentionDays) || 180)) * 24 * 60 * 60 * 1000;
    const removed = this.broker.pruneTerminal(cutoff, new Set(Array.from(protectedApprovalIds).map(String)));
    if (removed.length) this.persist();
    for (const approval of removed) this.clearProposalResend(approval.approvalId);
    return removed;
  }
  /** 启动或定时扫描：没有内存 waiter 的过期审批通过 onDecision 恢复 Job。 */
  sweepExpired(now = new Date()): ApprovalRequest[] {
    const changed = this.broker.expire(now);
    if (!changed.length) return changed;
    this.persist();
    for (const approval of changed) {
      this.audit('approval.expired', approval);
      if (this.waiters.has(approval.approvalId)) {
        const waiter = this.waiters.get(approval.approvalId)!;
        clearTimeout(waiter.timer);
        if (waiter.resendTimer) clearTimeout(waiter.resendTimer);
        this.waiters.delete(approval.approvalId);
        waiter.resolve({ status: approval.status, approval });
      } else {
        this.notifyDecision(approval);
      }
    }
    return changed;
  }

  decideFromPanel(code: string, decision: 'approve' | 'reject' | 'cancel', actor = 'panel'): ApprovalRequest {
    const current = this.broker.getByCode(code);
    if (!current) throw new Error('approval_not_found');
    const next = this.broker.decide(current.approvalId, {
      adminQq: actor,
      decision,
      at: new Date().toISOString(),
      reason: 'admin_panel',
    }, undefined, new Date(), true);
    this.persist();
    const waiter = this.waiters.get(next.approvalId);
    const hadWaiter = Boolean(waiter);
    if (waiter && next.status !== 'pending') {
      clearTimeout(waiter.timer);
      if (waiter.resendTimer) clearTimeout(waiter.resendTimer);
      this.waiters.delete(next.approvalId);
      waiter.resolve({ status: next.status, approval: next });
    }
    if (next.status !== 'pending' && !hadWaiter) this.notifyDecision(next);
    this.audit('approval.decided', next);
    return next;
  }

  async handleReply(input: {
    text: string;
    userId: string | number;
    groupId?: string | number;
    chatType: 'group' | 'private';
  }): Promise<{ handled: boolean; approval?: ApprovalRequest; reason?: string }> {
    const parsed = parseApprovalReply(input.text);
    if (!parsed) return { handled: false };
    const adminQq = String(input.userId || '');
    const current = this.broker.getByCode(parsed.code);
    const owners = this.options.ownerQqIds?.() || [];
    const allowedApprovers = current?.quorum === 'owner' ? owners.map(String) : this.options.adminQqIds().map(String);
    if (!allowedApprovers.includes(adminQq)) {
      if (current) {
        await this.sendReplyFeedback(input, current, 'not_an_approval_admin', '该审批回复未处理：当前账号无权审批。');
      }
      return { handled: true, reason: 'not_an_approval_admin' };
    }
    if (input.chatType === 'group') {
      if (!this.options.allowGroupReply()) {
        await this.sendReplyFeedback(input, current, 'group_approval_disabled', '该审批回复未处理：群聊审批已关闭，请改用私聊。', true);
        return { handled: true, reason: 'group_approval_disabled' };
      }
      const allowed = this.options.allowedGroupIds?.() || [];
      if (allowed.length && !allowed.map(String).includes(String(input.groupId))) {
        await this.sendReplyFeedback(input, current, 'approval_group_not_allowed', '该审批回复未处理：当前群不在审批白名单内。', true);
        return { handled: true, reason: 'approval_group_not_allowed' };
      }
    }
    if (!current) {
      await this.sendReplyFeedback(input, undefined, 'approval_not_found', '未找到对应的审批记录，可能已过期，请重新发起。', true);
      return { handled: true, reason: 'approval_not_found' };
    }
    if (current.requesterQq === adminQq) {
      return { handled: true, reason: 'requester_cannot_approve' };
    }
    if (current.status !== 'pending') {
      const expired = current.status === 'expired';
      const feedbackReason = expired ? 'approval_expired' : `approval_${current.status}`;
      await this.sendReplyFeedback(
        input,
        current,
        feedbackReason,
        expired ? '审批已过期，原操作未执行。' : '审批已结束，不能重复处理。',
      );
      return { handled: true, approval: current, reason: expired ? 'approval_expired' : 'approval_already_decided' };
    }
    const decision: ApprovalDecision = {
      adminQq,
      decision: parsed.decision,
      at: new Date().toISOString(),
      reason: input.chatType === 'group' ? 'group_admin_approval' : 'private_admin_approval',
    };
    let next: ApprovalRequest;
    try {
      next = this.broker.decide(current.approvalId, decision);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error || '');
      if (reason === 'approval_not_found') {
        await this.sendReplyFeedback(input, current, 'approval_not_found', '审批记录已失效，原操作未执行。');
        return { handled: true, reason: 'approval_not_found' };
      }
      if (reason === 'approval_admin_not_allowed') {
        await this.sendReplyFeedback(input, current, 'not_an_approval_admin', '该审批回复未处理：当前账号无权审批。');
        return { handled: true, reason: 'not_an_approval_admin' };
      }
      if (reason === 'approval_requester_cannot_decide') {
        return { handled: true, reason: 'requester_cannot_approve' };
      }
      throw error;
    }
    this.persist();
    const waiter = this.waiters.get(next.approvalId);
    const hadWaiter = Boolean(waiter);
    if (waiter && next.status !== 'pending') {
      clearTimeout(waiter.timer);
      if (waiter.resendTimer) clearTimeout(waiter.resendTimer);
      this.waiters.delete(next.approvalId);
      waiter.resolve({ status: next.status, approval: next });
    }
    if (next.status !== 'pending' && !hadWaiter) this.notifyDecision(next);
    this.audit('approval.decided', next);
    if (next.status === 'expired') {
      await this.sendReplyFeedback(input, next, 'approval_expired', '审批已过期，原操作未执行。');
      return { handled: true, approval: next, reason: 'approval_expired' };
    }
    if (next.status === 'rejected' || next.status === 'cancelled') {
      await this.sendReplyFeedback(
        input,
        next,
        `approval_${next.status}`,
        next.status === 'cancelled' ? '审批已取消，原操作未执行。' : '审批已拒绝，原操作未执行。',
      );
    }
    const confirmation = next.status === 'approved'
      ? `已批准 ${next.code}`
      : next.status === 'rejected'
        ? `已拒绝 ${next.code}`
        : next.status === 'cancelled' ? `已取消 ${next.code}` : `已记录 ${next.code}，等待其他管理员`;
    if (input.chatType === 'group' && this.options.sendGroup && input.groupId !== undefined) {
      void this.options.sendGroup(String(input.groupId), confirmation).catch?.(() => undefined);
    } else {
      void this.options.sendPrivate(adminQq, confirmation).catch?.(() => undefined);
    }
    return { handled: true, approval: next };
  }
}
