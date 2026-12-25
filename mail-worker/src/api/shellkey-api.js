import app from '../hono/hono';
import result from '../model/result';
import orm from '../entity/orm';
import email from '../entity/email';
import accountService from '../service/account-service';
import { emailConst, isDel } from '../const/entity-const';
import BizError from '../error/biz-error';
import { and, desc, eq, sql } from 'drizzle-orm';

// 系统同步用的短信邮箱：只允许访问这个账号下的邮件。
const SMS_ACCOUNT = 'sms@hanson.dpdns.org';

function requireSyncToken(c) {
	const expected = c.env.SHELLKEY_SYNC_TOKEN;
	if (!expected) {
		throw new BizError('ShellKey sync token is not configured', 503);
	}
	const authorization = c.req.header('authorization') || '';
	const bearer = authorization.toLowerCase().startsWith('bearer ')
		? authorization.slice(7).trim()
		: '';
	const token = bearer || (c.req.header('x-shellkey-token') || '').trim();
	if (!token || token !== expected) {
		throw new BizError('unauthorized', 401);
	}
}

function parseSmsId(body) {
	const smsId = Number(body?.smsId);
	if (!Number.isSafeInteger(smsId) || smsId <= 0) {
		throw new BizError('invalid smsId', 400);
	}
	return smsId;
}

async function findSmsEmail(c, smsId) {
	const accountRow = await accountService.selectByEmailIncludeDel(c, SMS_ACCOUNT);
	if (!accountRow || accountRow.isDel !== isDel.NORMAL) {
		return null;
	}

	const needle = `短信 ID：${smsId}`;
	const rows = await orm(c)
		.select({ emailId: email.emailId, messageId: email.messageId, unread: email.unread, text: email.text })
		.from(email)
		.where(
			and(
				eq(email.userId, accountRow.userId),
				eq(email.accountId, accountRow.accountId),
				eq(email.type, emailConst.type.RECEIVE),
				eq(email.isDel, isDel.NORMAL),
				sql`${email.text} LIKE ${'%' + needle + '%'}`
			)
		)
		.orderBy(desc(email.emailId))
		.limit(20)
		.all();

	// LIKE 会命中前缀相同但更长的短信 ID，这里按“短信 ID：<id> 后不是数字”精确过滤。
	const exact = new RegExp(`短信 ID：${smsId}(?!\\d)`);
	const row = rows.find(item => item.text && exact.test(item.text));
	return row ? { ...row, accountId: accountRow.accountId, userId: accountRow.userId } : null;
}

app.post('/shellkey/email/status', async (c) => {
	requireSyncToken(c);
	const smsId = parseSmsId(await c.req.json());
	const row = await findSmsEmail(c, smsId);
	if (!row) {
		return c.json(result.ok({ found: false }));
	}
	return c.json(result.ok({ found: true, emailId: row.emailId, messageId: row.messageId, unread: row.unread }));
});

app.post('/shellkey/email/read', async (c) => {
	requireSyncToken(c);
	const smsId = parseSmsId(await c.req.json());
	const row = await findSmsEmail(c, smsId);
	if (!row) {
		return c.json(result.ok({ found: false }));
	}

	await orm(c)
		.update(email)
		.set({ unread: emailConst.unread.READ })
		.where(
			and(
				eq(email.emailId, row.emailId),
				eq(email.userId, row.userId),
				eq(email.accountId, row.accountId)
			)
		)
		.run();

	return c.json(
		result.ok({
			found: true,
			emailId: row.emailId,
			messageId: row.messageId,
			unread: emailConst.unread.READ,
			updated: row.unread === emailConst.unread.READ ? 0 : 1
		})
	);
});
