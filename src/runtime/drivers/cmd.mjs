import { createActivityTracker, excerpt } from '../observation.mjs';
import {
  createForegroundNdjson,
  createSessionCapturer,
  replayForegroundNdjson,
  resolveDriverModelAndEffort,
} from './shared.mjs';
import { createStreamOutcome } from './stream-outcome.mjs';

const EXIT_ERRORS = {
  3: ['auth', 'Authentication required. Run cmd login or configure COMMAND_CODE_API_KEY in CI.'],
  4: ['permission_denied', 'Permission denied. Check the native workspace and tool policy.'],
  5: ['rate_limited', 'Rate limited. Retry after the account or provider limit resets.'],
  6: ['network', 'Could not reach Command Code or the configured model provider.'],
  7: ['server', 'The model service returned a server error. Retry later.'],
  8: ['max_turns', 'Command Code reached max_turns. See the trajectory for any partial output.'],
  9: ['no_response', 'The model returned no response.'],
  10: ['insufficient_credits', 'Insufficient credits. Check your Command Code or BYOK balance.'],
  130: ['interrupted', 'Command Code execution was interrupted.'],
};

const SESSION_ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,255}$/;

const TOOL_STATUS = {
  tool_queued: 'running',
  tool_running: 'running',
  tool_update: 'running',
  tool_completed: 'done',
  tool_errored: 'error',
  tool_denied: 'error',
  tool_hook_blocked: 'error',
};

function projectEvent(event, tracker) {
  if (event.type === 'text_delta' && typeof event.delta === 'string') {
    tracker.updateText({ key: 'cmd:text', text: event.delta, delta: true });
  }
  const status = Object.hasOwn(TOOL_STATUS, event.type) ? TOOL_STATUS[event.type] : null;
  if (!status || typeof event.toolCallId !== 'string') return;
  tracker.upsertActivity({
    key: event.toolCallId,
    tool: event.toolName,
    status,
    input: event.input ?? event.description,
    output: event.result ?? event.error ?? event.partial ?? event.hookOutput,
  });
}

function classifyNativeResult(result, exitCode, signal) {
  const native = result?.metadata || {};
  const entry = Object.hasOwn(EXIT_ERRORS, exitCode) ? EXIT_ERRORS[exitCode] : null;
  if (entry) native.error_kind = entry[0];
  if (signal) native.error_kind ||= 'interrupted';
  if (result?.subtype === 'max_turns') native.error_kind = 'max_turns';
  return { native, entry };
}

function finalizeResult(outcome, result, context, expectedConversationId, stderr) {
  const { exitCode, signal, stopReason } = context;
  const { native, entry } = classifyNativeResult(result, exitCode, signal);
  if (stopReason === 'hard_timeout') {
    return outcome.finalize(context, native);
  }
  const hint = entry?.[1] ?? (result?.subtype === 'max_turns' ? EXIT_ERRORS[8][1] : '');
  const detail = result?.error || (hint ? stderr.trim() : '');
  if (hint || detail)
    outcome.markTerminalFailure([hint, detail].filter(Boolean).join(' '), undefined, {
      override: true,
    });
  if (
    expectedConversationId &&
    result?.subtype === 'success' &&
    result.sessionId !== expectedConversationId
  ) {
    outcome.markTerminalFailure('Command Code did not confirm the requested native session ID.');
  }
  return outcome.finalize(context, native);
}

function readResult(frame) {
  const metadata = {
    ...(typeof frame.stopReason === 'string'
      ? { stop_reason: excerpt(frame.stopReason, 128).text }
      : {}),
    ...(Number.isFinite(frame.durationMs) ? { duration_ms: frame.durationMs } : {}),
  };
  const detail = frame.error?.message ?? frame.error ?? frame.message;
  const knownStop = {
    permission_denied: 'Command Code denied the requested operation.',
    interrupted: 'Command Code execution was interrupted.',
  };
  const error = Object.hasOwn(knownStop, frame.stopReason) ? knownStop[frame.stopReason] : null;
  return {
    metadata,
    subtype: frame.subtype,
    sessionId: frame.sessionId,
    error:
      error ||
      (typeof detail === 'string' && excerpt(detail, 1024).text) ||
      (frame.subtype !== 'success' && frame.subtype !== 'max_turns'
        ? 'Command Code reported a failed result.'
        : null),
  };
}

function createCmdSession({ onConversation, expectedConversationId } = {}) {
  const tracker = createActivityTracker();
  const session = createSessionCapturer(onConversation);
  const outcome = createStreamOutcome({ target: 'cmd', displayName: 'Command Code', tracker });
  let result = null;
  let stderr = '';
  return {
    warn: tracker.warn,
    snapshot: tracker.snapshot,
    writeStderr(chunk) {
      stderr = excerpt(stderr + String(chunk), 4096, true).text;
      outcome.noteStderr(chunk);
    },
    acceptEvent(frame) {
      tracker.touch();
      const event = frame.type === 'event' ? frame.event : null;
      if (event?.type === 'run_start' && isSessionId(event.sessionId)) {
        session.capture(event.sessionId);
      }
      if (event) projectEvent(event, tracker);
      if (frame.type !== 'result') return false;
      if (result) {
        outcome.markTerminalFailure('Command Code returned multiple terminal result frames.');
        return true;
      }
      if (isSessionId(frame.sessionId)) session.capture(frame.sessionId);
      result = readResult(frame);
      if (frame.subtype === 'success' && !result.error && typeof frame.finalText === 'string') {
        outcome.confirmCompletion({
          reply: frame.finalText,
          usage: frame.usage,
          conversationId: session.id,
        });
        tracker.updateText({ key: 'cmd:text', text: frame.finalText, status: 'done' });
      }
      if (frame.subtype === 'max_turns' && typeof frame.finalText === 'string') {
        tracker.updateText({ key: 'cmd:text', text: frame.finalText, status: 'error' });
      }
      return true;
    },
    finalize(context = {}) {
      const ctx = context && typeof context === 'object' ? context : { exitCode: context };
      return finalizeResult(outcome, result, ctx, expectedConversationId, stderr);
    },
  };
}

function isSessionId(id) {
  return typeof id === 'string' && SESSION_ID.test(id);
}

export const cmdDriver = {
  id: 'cmd',
  displayName: 'Command Code',
  installHint:
    'Command Code was not found. Install from https://commandcode.ai/docs and verify with ' +
    '`cmd --version` (`cmdc` on Windows).',
  humanResumeCommand(id) {
    const bin = process.platform === 'win32' ? 'cmdc' : 'cmd';
    return isSessionId(id) ? `${bin} --resume ${id}` : null;
  },
  resolveConfig(options = {}) {
    return resolveDriverModelAndEffort({
      ...options,
      targetId: 'cmd',
      defaultSendModel: 'inherit',
      defaultSendEffort: 'inherit',
      defaultAskEffort: 'inherit',
    });
  },
  buildInvocation({
    kind = 'send',
    prompt,
    model,
    effort,
    workspace,
    readonly = false,
    permissions = 'restricted',
    conversationId,
    pluginDir,
  }) {
    const read = kind === 'ask' || readonly;
    if (conversationId && !isSessionId(conversationId)) {
      throw new Error('Invalid Command Code native session ID.');
    }
    if (!read && permissions !== 'unrestricted') {
      throw new Error(
        'Command Code does not support restricted writable headless execution. ' +
          'Use --unrestricted to authorize --yolo.'
      );
    }
    const args = [
      '--output-format',
      'json',
      '--skip-onboarding',
      '--no-auto-update',
      '--no-skills',
      ...(pluginDir && !read ? ['--no-plugins', '--plugin-dir', pluginDir] : ['--safe-mode']),
      ...(read ? ['--permission-mode', 'plan'] : ['--yolo']),
      ...(model ? ['--model', model] : []),
      ...(effort ? ['--effort', effort] : []),
      ...(conversationId && kind !== 'ask' ? ['--resume', conversationId] : []),
      '--print',
    ];
    return { args, stdinText: prompt, cwd: workspace };
  },
  parseForegroundOutput(options) {
    return replayForegroundNdjson({ driver: cmdDriver, ...options });
  },
  createForegroundOutput: () => createForegroundNdjson(cmdDriver),
  createStreamSession: createCmdSession,
};
