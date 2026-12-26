import {legalPages} from './legal-content.js';
import {requestAccountDeletion,socialSafety,communityPolicyVersion} from './account-safety.js';
import {postingRestriction} from './community.js';
import {crownsView,rejectCrownOperation} from './crowns.js';
import {registerOwnerRuntime} from './owner-runtime.js';
import {legacyThemePreview} from './legacy-theme-preview.js';
import {competitiveProfile} from './competitive-records.js';
import {approvedEquipmentArt} from './equipment-artwork.js';
import {coordinatedArt,coordinatedArtworkStatus} from './coordinated-artwork.js';
import {regionalArt} from './regional-artwork.js';
import {presentationCatalog,presentationArt,recordedEquipment,presentedItem} from './equipment-presentation.js';
import {notificationSummary,acknowledgeNotifications,prepareReadBatch,applyReadBatch,unreadNotificationPage} from './notifications.js';
import {readArmyRoster,type RosterFilter} from './army-roster.js';
import {mutedSound,soundPreferences,soundFeedback} from './sound.js';
import {callingName,callingDescription} from './calling-presentation.js';
import Fastify, { type FastifyRequest, type FastifyReply } from 'fastify';
import cookie from '@fastify/cookie';
import formbody from '@fastify/formbody';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import {battleRewardNotes} from './battle-reward-notes.js';
import fastifyStatic from '@fastify/static';
import view from '@fastify/view';
import ejs from 'ejs';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { join } from 'node:path';
import { z } from 'zod';
import { type Config, projectRoot } from './config.js';
import {requestOriginAllowed,urlOrigin} from './request-origin.js';
import { type Database } from './db.js';
import { authenticate, registerAccount, createSession, findSession, type Session } from './auth.js';
import { passwordRecoveryPath, redeemPasswordRecovery } from './password-recovery.js';
import { getState, getBattle, recentBattles, listOpponents, type CharacterState } from './game.js';
import { executeCommand,readAttackRejection, type CommandKind } from './commands.js';
import {realmPolicy} from './realm-policy.js';
import {contentCatalog,approvedExpansionArt,preparedExpansionArt,expansionArtUse,questRarities} from './expansion-content.js';
import {displayedExperienceRules as experienceRules,experienceView,regionFilter,rememberRegion} from './experience.js';
import {gameplay} from './gameplay-rules.js';
import {announcements} from './announcements.js';
import {authenticationAttempt} from './security.js';
import { GameError } from './errors.js';
import { rules } from './rules.js';
import { landRules } from './land-rules.js';
import { alpha } from './alpha-rules.js';
import {strategy} from './strategy-rules.js';
import {community} from './community-rules.js';
import {refinements} from './refinement-rules.js';
import {pvp,bountyRules} from './pvp-rules.js';
import {publicProfile,ownedProperties,attackAvailability,recruitmentAvailability} from './profiles.js';
import {activityFeed,armyDashboard,feedCategory,relativeTime,battleTales} from './feeds.js';
import {bountyBoard as loadBountyBoard,bountyQuote,bountyPlacementAvailability,bountyHuntAvailability} from './bounties.js';
import {activeBountyCount} from './bounties.js';
import { navigation as nav, templateScreens, commandRoutes } from './http-contracts.js';
import {championCategories,formatStanding,hallOfChampions,rivalryHistory,opponentUnavailable} from './competition.js';

declare module 'fastify' { interface FastifyRequest { realmSession: Session | null; } }
const uuid = z.string().uuid();
const allowedScreens = new Set<string>(templateScreens);
const destination: Record<CommandKind, string> = {sound:'settings',heal:'home',tutorial:'home', vault_deposit:'vault',vault_withdraw:'vault',quest:'quests',quest_buy:'quests',recruit:'army',buy:'armory',sell:'armory',equip:'armory',attack:'battle',land_buy:'land',land_sell:'land',skill:'profile',profile:'profile',maintain:'armory',invite:'army',accept:'army',remove:'army',bounty_place:'bounties',bounty_cancel:'bounties',invite_code:'army',reject:'army',comment:'home',broadcast:'home',social_report:'home',social_remove:'home' };
const safeReturn=(value:unknown)=>{
  if(typeof value!=='string'||!value.startsWith('/game/'))return '/game/home';
  try{
    const url=new URL(value,'http://realm.invalid');if(url.origin!=='http://realm.invalid')return '/game/home';
    const market=url.pathname==='/game/land'||url.pathname==='/game/armory';
    const receipt=url.pathname.startsWith('/game/purchases/')&&uuid.safeParse(url.pathname.slice('/game/purchases/'.length)).success;
    if(!market&&!receipt)return '/game/home';
    const query=new URLSearchParams();if(url.pathname==='/game/armory'&&['weapon','armor','spell'].includes(url.searchParams.get('category')??''))query.set('category',url.searchParams.get('category')!);
    if(market&&uuid.safeParse(url.searchParams.get('command')).success)query.set('command',url.searchParams.get('command')!);
    const hash=/^#(?:item|property)-[a-z0-9-]{1,64}$/.test(url.hash)?url.hash:'';
    return url.pathname+(query.size?'?'+query:'')+hash;
  }catch{return '/game/home';}
};
const asBody = (request: FastifyRequest) => (request.body && typeof request.body === 'object' ? request.body : {}) as Record<string, unknown>;
const wantsJson = (request: FastifyRequest) => request.url.startsWith('/api/') || (request.headers.accept ?? '').includes('application/json');

export async function createApp(options: { db: Database; config: Config; logger?: boolean; legacyTheme?: true }) {
  const { db, config } = options;
  const useLegacyTheme = legacyThemePreview(options.legacyTheme,config);
  const app = Fastify({ logger: options.logger ? {
    level:'info',
    redact:['req.headers.cookie','req.headers.authorization','req.body.password','req.body.passwordConfirmation','req.body.token'],
    serializers:{req(request: FastifyRequest) {
      if (request.originalUrl?.split('?')[0] === passwordRecoveryPath || request.url?.split('?')[0] === passwordRecoveryPath) {
        return {method:request.method,url:passwordRecoveryPath};
      }
      const version = request.headers?.['accept-version'];
      return {method:request.method,url:request.url,version:typeof version === 'string' ? version : undefined,host:request.host,
        remoteAddress:request.ip,remotePort:request.socket?.remotePort};
    }},
  } : false,
    bodyLimit: 16384, trustProxy: false });
  const ownerTelemetry=registerOwnerRuntime(app,config);
  await app.register(cookie);
  await app.register(formbody);
  // Chromium submits Origin: null for HTML POST forms under no-referrer.
  // Keep same-origin form origins available for the strict CSRF check while
  // withholding referrers on requests to other sites.
  await app.register(helmet, { referrerPolicy:{policy:'same-origin'}, contentSecurityPolicy: { directives: { defaultSrc: ["'self'"],
    scriptSrc: ["'self'"], styleSrc: ["'self'"], imgSrc: ["'self'"], fontSrc: ["'self'"],
    objectSrc: ["'none'"], frameAncestors: ["'none'"], formAction: ["'self'"], upgradeInsecureRequests: config.secureCookies ? [] : null } } });
  await app.register(rateLimit, { global:true,max:config.nodeEnv==='test'?100000:600,timeWindow:'1 minute',allowList:request=>request.url.startsWith('/assets/')||request.url.split('?')[0]==='/healthz' });
  await app.register(fastifyStatic, { root: join(projectRoot, 'public'), prefix: '/assets/', maxAge: '1h',dotfiles:'deny',index:false,list:false });
  // Rules used by shared/nested views are application constants, not optional
  // page locals. This also covers direct views and error rendering contexts.
  await app.register(view, { engine: { ejs }, root: join(projectRoot, 'views'), defaultContext: { uiTheme:!useLegacyTheme, callingName,callingDescription,notifications:{home:0,army:0,events:[]},sound:mutedSound,soundEvent:null, competitiveProfile:null,champions:null,recentRivals:[],rivalry:null,championCategories,formatStanding,bountyCount:0,nextBountyExpiry:null,gameplay,experience:null,experienceRules,announcements, recruitment:{allowed:false,reason:'Review in Recruit.',status:'none',automatic:false},refinements, bountyRules, pvp, bountyPlacement:{allowed:false,reason:'Review contract eligibility.'},developmentBotBountiesEnabled:false } });
  app.decorateRequest('realmSession', null);

  const setSessionCookie = (reply: FastifyReply, token: string, authenticated: boolean) => reply.setCookie('kr_session', token, {
    path: '/', httpOnly: true, sameSite: 'lax', secure: config.secureCookies, maxAge: authenticated ? 30 * 86400 : 86400,
  });

  app.addHook('onRequest', async (request, reply) => {
    if (request.method==='GET'&&request.routeOptions.url==='/owner-runtime/v1')return;
    if (request.url.startsWith('/assets/') || request.url.split('?')[0] === '/healthz') return;
    request.realmSession = await findSession(db, request.cookies.kr_session);
    if (!request.realmSession && (request.method === 'GET' || request.method === 'HEAD')) {
      const fresh = await createSession(db, null);
      request.realmSession = fresh.session;
      setSessionCookie(reply, fresh.token, false);
    }
    reply.header('Cache-Control', 'no-store');
  });

  app.addHook('preHandler', async request => {
    if (['GET', 'HEAD', 'OPTIONS'].includes(request.method)) return;
    const session = request.realmSession;
    const csrf = request.headers['x-csrf-token'] ?? asBody(request).csrf;
    const origin = request.headers.origin;
    if (!session || typeof csrf !== 'string' || !/^[a-f0-9]{64}$/.test(csrf) ||
        !timingSafeEqual(Buffer.from(csrf), Buffer.from(session.csrf_token))) {
      throw new GameError('CSRF_REJECTED', 'Your session changed or the form expired. Reload the page and try again.', 403);
    }
    const allowedOrigin=requestOriginAllowed(config,request.headers);
    if (!allowedOrigin || (origin!==undefined&&origin!==config.origin)) {
      // Server-only diagnostics: no cookies, tokens, passwords, request bodies,
      // URL paths or Referer queries. Forwarding headers are evidence, not trust.
      const details={event:allowedOrigin?'codespaces_origin_rewrite':'origin_rejected',
        configuredOrigin:config.origin,originSource:config.originSource,port:config.port,
        receivedOrigin:origin==='null'?'null':urlOrigin(origin),refererOrigin:urlOrigin(request.headers.referer),
        hostOrigin:urlOrigin('https://'+request.headers.host),
        forwardedHostOrigin:urlOrigin('https://'+request.headers['x-forwarded-host']),
        forwardedProto:['http','https'].includes(String(request.headers['x-forwarded-proto']))?request.headers['x-forwarded-proto']:null,
        fetchSite:['same-origin','same-site','cross-site','none'].includes(String(request.headers['sec-fetch-site']))?request.headers['sec-fetch-site']:null};
      if(allowedOrigin)request.log.info(details,'Validated Codespaces-rewritten Origin against the canonical Referer');
      else request.log.warn(details,'Rejected request Origin');
    }
    if (!allowedOrigin) {
      throw new GameError('ORIGIN_REJECTED','This form was opened from a different realm address. Open the current realm address and reload the page.',403);
    }
  });

  async function requireAccount(request: FastifyRequest, reply: FastifyReply) {
    if (request.realmSession?.account_id) return;
    if (wantsJson(request)) throw new GameError('SIGN_IN_REQUIRED', 'Sign in to enter the realm.', 401);
    return reply.redirect('/login?returnTo='+encodeURIComponent(safeReturn(request.url)));
  }

  async function render(request: FastifyRequest, reply: FastifyReply, screen: string, data: Record<string, unknown> = {}) {
    if (!allowedScreens.has(screen)) throw new Error('Unknown server-selected template.');
    const session = request.realmSession;
    let state = (data.state as CharacterState | undefined) ?? (session?.account_id ? await getState(db, session.account_id,config) : null);
    const alpha=presentationCatalog(contentCatalog(state?.rulesetId),state?.presentationId);
    let notice: string | null = null;
    let actionResult: Record<string,unknown> | null = null;
    const query = request.query as { command?: string; category?: string;area?:string;tab?:string;bulk?:unknown;calling?:string;roster?:string };
    if (session?.account_id && uuid.safeParse(query?.command).success) {
      const receipt = (await db.query('SELECT result FROM command_receipts WHERE account_id=$1 AND command_id=$2', [session.account_id, query.command])).rows[0];
      notice = receipt?.result?.kind==='attack'?'Your battle is recorded. View it in Battles.':receipt?.result?.kind==='profile'?String(receipt.result.message).replace(/\b(Freeblade|Warden|Spellward)\b/g,key=>callingName(key)):receipt?.result?.message ?? null;
      actionResult = receipt?.result ?? null;
    }
    // Confirmation is derived only from this account's durable receipt. Missing
    // legacy metadata keeps the existing generic notice rather than invented data.
    if(notice)notice=notice.replace(/^Maximum spirit increased by /,'Maximum Stamina increased by ');
    const purchaseData=actionResult?.data as {itemId?:string;propertyId?:string;itemName?:string;quantity?:number;goldSpent?:number}|undefined;
    const purchaseEntry=screen==='armory'&&actionResult?.kind==='buy'?alpha.items.find(i=>i.id===purchaseData?.itemId):
      screen==='land'&&actionResult?.kind==='land_buy'?alpha.properties.find(p=>p.id===purchaseData?.propertyId):null;
    const purchaseFeedback=purchaseEntry&&Number.isSafeInteger(purchaseData?.quantity)&&Number(purchaseData?.quantity)>0&&Number.isSafeInteger(purchaseData?.goldSpent)&&Number(purchaseData?.goldSpent)>=0?
      {id:purchaseEntry.id,name:purchaseData?.itemName??purchaseEntry.name,quantity:purchaseData!.quantity,goldSpent:purchaseData!.goldSpent,commandId:actionResult!.commandId}:null;
    const playerExperience=state?await experienceView(db,state.id):null;
    if(state&&session?.account_id&&playerExperience?.rewardSummary.newlyPaid.length)state=await getState(db,session.account_id,config);
    const board=data.bountyBoard as {activeCount?:number;nextExpiryAt?:string|null}|undefined;
    const counts=state&&['battle','bounties','bounty-new','bounty-confirm'].includes(screen)?board?.activeCount!==undefined?{count:board.activeCount,nextExpiryAt:board.nextExpiryAt??null}:await activeBountyCount(db,new Date(state.serverTime),config.developmentBotsEnabled&&config.developmentBotBountiesEnabled,config.developmentBotsEnabled):{count:0,nextExpiryAt:null};
    const notificationFeed=[...((data.feed as {entries:any[]}|undefined)?.entries??[]),...((data.bountyBoard as {attentionFeed:any[]}|undefined)?.attentionFeed??[])];
    for(const tale of (data.tales as {entries:any[]}|undefined)?.entries??[])notificationFeed.push({id:tale.id,kind:'battle',data:{defenderId:tale.defenderId}});
    if(screen==='army'&&query.tab==='dashboard')for(const event of (data.armyEvents as any[]|undefined)??[])
      notificationFeed.push({id:event.id,kind:'army',data:{event:event.kind,actorId:event.actor_id,targetId:event.target_id}});
    const shownBattle=data.battle as {id?:string;defenderId?:string}|undefined;
    if(screen==='report'&&state&&shownBattle?.id&&shownBattle.defenderId===state.id){
      notificationFeed.push({id:shownBattle.id,kind:'battle',data:{defenderId:state.id}});
      for(const event of(await db.query(`SELECT e.id,b.target_id,b.sponsor_id,b.claimant_id FROM bounty_events e JOIN bounties b ON b.id=e.bounty_id WHERE b.battle_id=$1 AND e.kind='claimed' AND b.target_id=$2`,[shownBattle.id,state.id])).rows)
        notificationFeed.push({id:event.id,kind:'bounty',data:{event:'claimed',targetId:event.target_id,sponsorId:event.sponsor_id,claimantId:event.claimant_id}});
    }
    const readBatchId=state&&['home','notifications'].includes(screen)?await prepareReadBatch(db,state.id):null;
    const chosenRegion=regionFilter(query.area,alpha.id);
    if(screen==='quests'&&state&&chosenRegion)await rememberRegion(db,state.id,chosenRegion);
    return reply.viewAsync('layout.ejs', { uiTheme:!useLegacyTheme,
      screen, state,approvedEquipmentArt,coordinatedArt,regionalArt,presentationArt,recordedEquipment,authoritativeItems:contentCatalog(state?.rulesetId).items,approvedExpansionArt,preparedExpansionArt,expansionArtUse,rareQuestPolicy:state?.rareEquipmentEnabled?questRarities:null,competitiveProfile:null,champions:null,recentRivals:[],rivalry:null,championCategories,formatStanding,battleRewardNotes, bountyCount:counts.count,nextBountyExpiry:counts.nextExpiryAt,nav, rules, landRules, alpha, strategy, community, relativeTime, gameplay,experienceRules,announcements,questEquipment:null,tradeQuote:null,rivalRefresh:randomUUID(), developmentBotsEnabled:config.developmentBotsEnabled,developmentBotRecruitmentEnabled:config.developmentBotRecruitmentEnabled,developmentBotBountiesEnabled:config.developmentBotBountiesEnabled, actionResult,purchaseFeedback,
      bountyBoard:{active:[],history:[],eligible:false},
      category: ['weapon','armor','spell'].includes(query?.category??'') ? query.category : 'weapon',
      marketBulkId:typeof query.bulk==='string'?query.bulk:null,
      questArea:chosenRegion??playerExperience?.region??'all',
      socialMute:state?await postingRestriction(db,state.id,new Date(state.serverTime)):null,readBatchId,notifications:state?await notificationSummary(db,state.id,notificationFeed):{home:0,army:0,events:[]},
      communityPolicyVersion,blockedPlayers:state&&screen==='settings'?(await db.query('SELECT b.blocked_id AS id,c.name FROM social_blocks b JOIN characters c ON c.id=b.blocked_id WHERE b.character_id=$1 ORDER BY b.created_at DESC',[state.id])).rows:[],showCalling:query.calling==='1',profileTab:['skills','battles','comments'].includes(query.tab??'')?query.tab:'player',
      recruitment:{allowed:false,reason:'Review this army request in Recruit.',status:'none',automatic:false},publicCharacter:null,profileProperties:state?ownedProperties(state):[],combatTarget:null,tales:{entries:[],nextCursor:null},bountyQuote:null,bountyPlacement:{allowed:false,reason:'Review contract eligibility.'},bountyTarget:null,vaultEntries:[],
      feedTab:feedCategory((request.query as {feed?:string}).feed),feed:{entries:[],nextCursor:null},
      armyTab:query.tab==='army'||query.tab==='dashboard'?query.tab:'recruit',armyEvents:[],rosterFilter:['accepted','incoming','outgoing'].includes(query.roster??'')?query.roster:'all',
      csrf: session?.csrf_token ?? '', accountName: session?.username ?? '',
      commandId: randomUUID, notice, error: null, opponents: [], nextOpponentCursor:null, battles: [], battle: null,
      sound:state?await soundPreferences(db,state.id):mutedSound,soundEvent:soundFeedback(data.actionResult??actionResult,data.battle,state?.id),experience:playerExperience,title: 'Kingdoms Restored', authMode: 'login', returnTo:safeReturn((request.query as {returnTo?:string}).returnTo??asBody(request).returnTo),formValues: { username: '', name: '' }, ...data,
    });
  }

  app.get('/healthz', async () => { await db.query('SELECT 1'); return { status: 'ready', artwork:coordinatedArtworkStatus(),ruleset: alpha.id,release:'phase4.7',commit:/^[a-f0-9]{40}$/.test(process.env.KINGDOM_RELEASE_SHA??'')?process.env.KINGDOM_RELEASE_SHA:null }; });
  app.get('/', async (request, reply) => reply.redirect(request.realmSession?.account_id ? '/game/home' : '/login'));
  const authLimit = { config: { rateLimit: { max: config.nodeEnv === 'test' ? 10000 : 10, timeWindow: '1 minute' } } };
  function policyPage(request:FastifyRequest,reply:FastifyReply,page:keyof typeof legalPages,deletion=false,receipt:string|null=null){
    const [title,sections]=legalPages[page];
    return reply.view('legal-public.ejs',{title,sections,deletion,receipt,csrf:request.realmSession?.csrf_token??''});
  }
  for(const page of ['privacy','terms','community','deletion'] as const)
    app.get('/legal/'+page,async(request,reply)=>policyPage(request,reply,page));
  app.get('/account-deletion',async(request,reply)=>{
    let receipt:string|null=null;
    if(request.realmSession?.account_id)receipt=(await db.query("SELECT id FROM account_deletion_requests WHERE account_id=$1 AND status='pending'",[request.realmSession.account_id])).rows[0]?.id??null;
    return policyPage(request,reply,'deletion',true,receipt);
  });
  app.post('/account-deletion/requests',authLimit,async(request,reply)=>{
    const body=asBody(request);
    if(body.confirm!=='request-account-deletion')throw new GameError('DELETION_CONFIRMATION_REQUIRED','Confirm that you request account and data deletion.');
    const account=await authenticate(db,body.username,body.password);
    if(request.realmSession?.account_id&&request.realmSession.account_id!==account.accountId)
      throw new GameError('INVALID_CREDENTIALS','Confirm the account currently signed in.',401);
    const receipt=await requestAccountDeletion(db,account.accountId,account.verifiedPasswordHash);
    return policyPage(request,reply,'deletion',true,receipt.id);
  });
  for(const action of ['block','unblock','report'] as const)app.post('/game/safety/'+action,{preHandler:requireAccount},async(request,reply)=>{
    const body=asBody(request),target=uuid.safeParse(body.targetCharacterId);
    if(!target.success)throw new GameError('INVALID_PLAYER','Choose a valid player.');
    await socialSafety(db,request.realmSession!.account_id!,target.data,action,String(body.reason??''));
    return reply.redirect('/game/settings',303);
  });
  for (const mode of ['login', 'register'] as const) {
    app.get('/' + mode, async (request, reply) => {
      const query = request.query as {returnTo?:string; passwordReset?:string};
      if (request.realmSession?.account_id) return reply.redirect(safeReturn(query.returnTo));
      return render(request, reply, 'auth', {
        authMode: mode, title: mode === 'login' ? 'Enter the realm' : 'Raise your banner',
        ...(mode === 'login' && query.passwordReset === '1' ? {notice:'Password updated. Sign in with your new password.'} : {}),
      });
    });
  }
  app.post('/register', authLimit, async (request, reply) => {
    await authenticationAttempt(db,'registration',asBody(request).username);
    const body=asBody(request);
    if(body.communityPolicy!==communityPolicyVersion)throw new GameError('COMMUNITY_TERMS_REQUIRED','Accept the Terms and Community Guidelines before creating a public character.',409);
    const account = await registerAccount(db,body,{communityPolicy:communityPolicyVersion});
    const fresh = await createSession(db, account.accountId, request.realmSession?.token_hash);
    setSessionCookie(reply, fresh.token, true);
    // Show an optional introduction once, directly after character creation.
    // Ordinary login/navigation never redirects existing players into a guide.
    return reply.redirect('/game/tutorial', 303);
  });
  app.post('/login', authLimit, async (request, reply) => {
    const body = asBody(request);
    const account = await authenticate(db, body.username, body.password);
    const fresh = await createSession(db, account, request.realmSession?.token_hash);
    setSessionCookie(reply, fresh.token, true);
    return reply.redirect(safeReturn(body.returnTo), 303);
  });
  app.get(passwordRecoveryPath, async (request, reply) => {
    reply.header('Referrer-Policy','no-referrer').header('X-Robots-Tag','noindex, nofollow');
    // Keep the fragment on this page until local JavaScript reads and removes it.
    return reply.viewAsync('password-reset.ejs',{csrf:request.realmSession?.csrf_token ?? ''});
  });
  app.post(passwordRecoveryPath, {
    config:{rateLimit:{max:10,timeWindow:'1 minute'}},
    bodyLimit:4096,
  }, async (request, reply) => {
    const accountId = await redeemPasswordRecovery(db, asBody(request));
    request.log.info({event:'owner_password_recovery_redeemed'}, 'Password recovery completed');
    if (!request.realmSession?.account_id || request.realmSession.account_id === accountId) {
      reply.clearCookie('kr_session', {path:'/',httpOnly:true,secure:config.secureCookies,sameSite:'lax'});
    }
    return reply.code(204).send();
  });
  app.post('/logout', async (request, reply) => {
    if (request.realmSession) await db.query('DELETE FROM sessions WHERE token_hash=$1', [request.realmSession.token_hash]);
    reply.header('Clear-Site-Data','"storage", "cache"');
    reply.clearCookie('kr_session', { path: '/',httpOnly:true,secure:config.secureCookies,sameSite:'lax' });
    return reply.redirect('/login', 303);
  });

  app.get('/rules', async (request, reply) => render(request, reply, 'rules', { title: 'Rules of this realm' }));
  for (const { id: screen, label: title } of nav) {
    app.get('/game/' + screen, { preHandler: requireAccount }, async (request, reply) => {
      const state = await getState(db, request.realmSession!.account_id!,config);
      if(screen==='army'){
        const query=request.query as {after?:string;roster?:RosterFilter};
        if(query.after||query.roster){const page=await readArmyRoster(db,state.id,config,query.after,query.roster??'all');state.army={...state.army,links:page.links,nextCursor:page.nextCursor};}
      }
      return render(request, reply, screen, { title, state,
        ...(screen === 'battle' ? { battles: await recentBattles(db, state.id) } : {}),
        ...(screen==='home'?{feed:await activityFeed(db,state.id,feedCategory((request.query as {feed?:string}).feed),(request.query as {after?:string}).after)}:{}),
        ...(screen==='army'?{armyEvents:await armyDashboard(db,state.id)}:{}),
        ...(screen === 'battle' ? await (async () => {
          const query=request.query as {after?:string;rotation?:unknown};
          const page=await listOpponents(db,state.id,query.after,config.developmentBotsEnabled,config.developmentBotRecruitmentEnabled,query.rotation);
          return {opponents:page.opponents,nextOpponentCursor:page.nextCursor};
        })() : {}),
      });
    });
  }
  app.get('/game/crowns',{preHandler:requireAccount},async(request,reply)=>{const state=await getState(db,request.realmSession!.account_id!,config);return render(request,reply,'crowns',{title:'Crowns Market',crowns:await crownsView(db,state.id)});});
  for(const path of ['/game/crowns/purchase','/game/crowns/consume','/game/crowns/grant','/api/v1/crowns/purchases','/api/v1/crowns/consumptions','/api/v1/crowns/grants','/api/v1/crowns/refunds'])app.post(path,{preHandler:requireAccount},async request=>{return rejectCrownOperation();});
  app.get('/game/achievements',{preHandler:requireAccount},async(request,reply)=>render(request,reply,'achievements',{title:'Achievements'}));
  app.get('/game/champions',{preHandler:requireAccount},async(request,reply)=>{
    const state=await getState(db,request.realmSession!.account_id!,config);
    return render(request,reply,'champions',{title:'Hall of Champions',state,champions:await hallOfChampions(db,state.id,(request.query as {category?:unknown}).category,(request.query as {after?:unknown}).after)});
  });
  app.get('/api/v1/champions',{preHandler:requireAccount},async request=>{
    const id=(await db.query('SELECT id FROM characters WHERE account_id=$1',[request.realmSession!.account_id!])).rows[0]!.id;
    return hallOfChampions(db,id,(request.query as {category?:unknown}).category,(request.query as {after?:unknown}).after);
  });
  app.get('/game/tutorial',{preHandler:requireAccount},async(request,reply)=>render(request,reply,'tutorial',{title:'Tutorial'}));
  app.get('/api/v1/achievements',{preHandler:requireAccount},async request=>{const state=await getState(db,request.realmSession!.account_id!,config);return experienceView(db,state.id);});
  app.get('/game/quests/:id/requirements',{preHandler:requireAccount},async(request,reply)=>{
    const state=await getState(db,request.realmSession!.account_id!,config),quest=state.quests.find(q=>q.id===(request.params as {id:string}).id);
    if(!quest)throw new GameError('QUEST_NOT_FOUND','That quest is not available.',404);
    const missing=Object.entries(quest.missing).map(([id,quantity])=>({item:presentedItem(contentCatalog(state.rulesetId).items.find(item=>item.id===id)!,state.presentationId),quantity,cost:contentCatalog(state.rulesetId).items.find(item=>item.id===id)!.price*quantity}));
    return render(request,reply,'quest-equipment',{title:'Quest requirements',state,questEquipment:{quest,missing,total:quest.missingCost,shortfall:Math.max(0,quest.missingCost-state.gold)}});
  });
  app.get('/game/purchases/:id',{preHandler:requireAccount},async(request,reply)=>{
    const id=(request.params as {id:string}).id.toLowerCase();if(!uuid.safeParse(id).success)throw new GameError('PURCHASE_NOT_FOUND','That purchase was not found.',404);
    const accountId=request.realmSession!.account_id!;
    const receipt=(await db.query("SELECT result FROM command_receipts WHERE account_id=$1 AND command_id=$2 AND kind IN ('buy','land_buy')",[accountId,id])).rows[0]?.result;
    if(!receipt)throw new GameError('PURCHASE_NOT_FOUND','That purchase was not found.',404);
    const saved=receipt.data??{};
    const state=await getState(db,accountId,config),land=receipt.kind==='land_buy';
    const entry=land?state.land.properties.find(p=>p.id===saved.propertyId):contentCatalog(state.rulesetId).items.find(i=>i.id===saved.itemId);
    if(!entry)return render(request,reply,'purchase',{title:'Saved purchase',state,actionResult:receipt,purchase:{type:land?'land':'equipment',entry:null,category:['weapon','armor','spell'].includes(saved.category)?saved.category:'weapon'}});
    const owned=land?(entry as CharacterState['land']['properties'][number]).owned:state.inventory.find(i=>i.id===entry.id)?.quantity??0;
    const available=state.level<entry.level?0:land?(entry as CharacterState['land']['properties'][number]).maxAffordable:Math.min(alpha.limits.transaction,contentCatalog(state.rulesetId).limits.inventory-owned,Math.floor(state.gold/(entry.price??Infinity)));
    const steps=land?(entry as CharacterState['land']['properties'][number]).priceSteps:Array.from({length:Math.max(1,available)},()=>entry.price??0);
    const costSteps=steps.map((_,i)=>steps.slice(0,i+1).reduce((n,p)=>n+p,0));
    return render(request,reply,'purchase',{title:'Purchase complete',state,actionResult:receipt,purchase:{type:land?'land':'equipment',entry:land?entry:recordedEquipment(entry as import('./alpha-rules.js').ItemDefinition,{name:saved.itemName,presentationId:saved.presentationId}),receiptName:saved.itemName??(land?contentCatalog(state.rulesetId).properties.find(p=>p.id===entry.id)!.name:entry.name),owned,available,costSteps}});
  });
  app.get('/game/profile', {preHandler:requireAccount}, async(request,reply)=>{
    const state=await getState(db,request.realmSession!.account_id!,config);
    return render(request,reply,'profile',{title:'Character',state,competitiveProfile:await competitiveProfile(db,state.id),tales:await battleTales(db,state.id,state.id,(request.query as {after?:string}).after),
      feed:await activityFeed(db,state.id,'comments',(request.query as {after?:string}).after,state.id)});
  });
  app.get('/game/players/:id',{preHandler:requireAccount},async(request,reply)=>{
    const id=(request.params as {id:string}).id.toLowerCase();if(!uuid.safeParse(id).success)throw new GameError('CHARACTER_NOT_FOUND','That warrior was not found.',404);
    const state=await getState(db,request.realmSession!.account_id!,config);
    if(id===state.id)return reply.redirect('/game/profile?tab='+(['skills','battles','comments'].includes((request.query as {tab?:string}).tab??'')?(request.query as {tab:string}).tab:'player')+(uuid.safeParse((request.query as {command?:string}).command).success?'&command='+(request.query as {command:string}).command:''));
    const character=await publicProfile(db,id,config);
    return render(request,reply,'profile',{title:character.name,state,publicCharacter:character,competitiveProfile:await competitiveProfile(db,character.id),profileProperties:character.properties,profileTab:['comments','battles'].includes((request.query as {tab?:string}).tab??'')?(request.query as {tab:string}).tab:'player',
      recruitment:await recruitmentAvailability(db,state,character,config.developmentBotRecruitmentEnabled),bountyPlacement:await bountyPlacementAvailability(db,state.id,id,new Date(state.serverTime),config.developmentBotBountiesEnabled),combatTarget:attackAvailability(state,character,config.developmentBotsEnabled),rivalry:await rivalryHistory(db,state.id,id),tales:await battleTales(db,id,state.id,(request.query as {after?:string}).after),
      feed:await activityFeed(db,state.id,'comments',(request.query as {after?:string}).after,id)});
  });
  app.get('/game/settings',{preHandler:requireAccount},async(request,reply)=>render(request,reply,'settings',{title:'Settings'}));
  app.get('/game/vault',{preHandler:requireAccount},async(request,reply)=>{
    const state=await getState(db,request.realmSession!.account_id!,config);
    const vaultEntries=(await db.query('SELECT amount,reason,balance_after,created_at FROM vault_entries WHERE character_id=$1 ORDER BY created_at DESC,id DESC LIMIT 20',[state.id])).rows;
    return render(request,reply,'vault',{title:'Vault',state,vaultEntries});
  });
  app.get('/game/bounties/new',{preHandler:requireAccount},async(request,reply)=>{
    const id=(request.query as {target?:string}).target;
    if(!uuid.safeParse(id).success)throw new GameError('CHARACTER_NOT_FOUND','Choose a warrior from their profile.',404);
    const state=await getState(db,request.realmSession!.account_id!,config),character=await publicProfile(db,id!,config);
    const availability=await bountyPlacementAvailability(db,state.id,character.id,new Date(state.serverTime),config.developmentBotBountiesEnabled);
    return render(request,reply,'bounty-new',{title:'Add to Bounty List',state,bountyTarget:character,bountyPlacement:availability});
  });
  app.post('/game/bounties/preview',{preHandler:requireAccount},async(request,reply)=>{
    const parsed=z.object({targetCharacterId:uuid,amount:z.coerce.number().int().min(bountyRules.minimum).max(bountyRules.maximum)}).safeParse(asBody(request));
    if(!parsed.success)throw new GameError('INVALID_COMMAND','Choose a whole bounty amount between 1 and 10,000 gold.');
    const state=await getState(db,request.realmSession!.account_id!,config);
    const now=(await db.query('SELECT clock_timestamp() AS now')).rows[0]!.now;
    const quote=await bountyQuote(db,state.id,parsed.data.targetCharacterId,parsed.data.amount,new Date(now),config.developmentBotBountiesEnabled);
    return render(request,reply,'bounty-confirm',{title:'Confirm bounty',state,bountyQuote:quote});
  });
  app.get('/game/bounties',{preHandler:requireAccount},async(request,reply)=>{
    const accountId=request.realmSession!.account_id!;
    const character=(await db.query('SELECT id FROM characters WHERE account_id=$1',[accountId])).rows[0];
    if(!character)throw new GameError('CHARACTER_NOT_FOUND','Your character was not found.',404);
    const board=await loadBountyBoard(db,character.id,config.developmentBotBountiesEnabled,config.developmentBotsEnabled);
    const state=await getState(db,accountId,config);
    return render(request,reply,'bounties',{title:'Bounty List',state,bountyBoard:board});
  });
  app.get('/game/battles/:id', { preHandler: requireAccount }, async (request, reply) => {
    const id = (request.params as {id:string}).id;
    if (!uuid.safeParse(id).success) throw new GameError('BATTLE_NOT_FOUND', 'That battle was not found.', 404);
    const battle = await getBattle(db, request.realmSession!.account_id!, id);
    const state=await getState(db,request.realmSession!.account_id!,config);
    const opponentId=battle.attacker_id===state.id?battle.defender_id:battle.attacker_id;
    let combatTarget;
    try{
      const hunt=battle.attacker_id===state.id&&typeof battle.result.bountyHuntId==='string'?await bountyHuntAvailability(db,state.id,opponentId,battle.result.bountyHuntId,new Date(state.serverTime),config.developmentBotsEnabled&&config.developmentBotBountiesEnabled,config.developmentBotsEnabled):null;
      combatTarget={...attackAvailability(state,await publicProfile(db,opponentId,config),config.developmentBotsEnabled,!!hunt?.allowed),...(hunt?.allowed?{bountyId:hunt.bountyId}:{})};
    }
    catch(error){if(!(error instanceof GameError)||error.code!=='CHARACTER_NOT_FOUND')throw error;combatTarget=opponentUnavailable(opponentId);}
    return render(request, reply, 'report', { state,combatTarget,battle: {...battle.result,id:battle.id,createdAt:battle.result.createdAt??new Date(battle.created_at).toISOString(),attackerId:battle.attacker_id,defenderId:battle.defender_id,winnerId:battle.outcome==='attacker_win'?battle.attacker_id:battle.defender_id}, title: 'Battle report' });
  });

  app.get('/api/v1/attack-receipts/:id',{preHandler:requireAccount},async request=>{
    const id=uuid.safeParse((request.params as {id:string}).id);
    if(!id.success)throw new GameError('INVALID_COMMAND_ID','Invalid attack reference.',400);
    const {rows}=await db.query(
      "SELECT kind,result FROM command_receipts WHERE account_id=$1 AND command_id=$2",
      [request.realmSession!.account_id!,id.data.toLowerCase()]);
    const receipt=rows[0];
    const battleId=receipt?.result?.battleId;
    if(receipt?.kind==='attack'&&uuid.safeParse(battleId).success)return {status:'committed',battleId};
    const rejection=readAttackRejection(receipt?.kind);
    if(rejection){
      const {code,message}=rejection;
      return {status:'rejected',error:{code,message}};
    }
    return {status:'unknown'};
  });

  for (const route of commandRoutes) {
    for (const url of [route.html, route.api]) {
      app.post(url, { preHandler: requireAccount, config: { rateLimit: { max: config.nodeEnv === 'test' ? 10000 : 90, timeWindow: '1 minute',hook:'preHandler',keyGenerator:(request:FastifyRequest)=>request.realmSession?.account_id??request.ip } } }, async (request, reply) => {
        const body = asBody(request);
        const input = route.kind === 'quest' || route.kind === 'quest_buy' ? { ...body, questId: (request.params as {id:string}).id } : body;
        const recoverableAttack=url==='/game/battle/attack'&&wantsJson(request)&&request.headers['x-kr-attack-recovery']==='1';
        let result;
        try{result = await executeCommand(db, request.realmSession!.account_id!, request.headers['idempotency-key'] ?? body.commandId, route.kind, input,{developmentBotsEnabled:config.developmentBotsEnabled,developmentBotRecruitmentEnabled:config.developmentBotRecruitmentEnabled,developmentBotBountiesEnabled:config.developmentBotBountiesEnabled,recordAttackRejection:recoverableAttack});}catch(error){
          if(!wantsJson(request)&&error instanceof GameError&&error.code==='SOCIAL_MUTED')return reply.redirect(route.kind==='comment'&&uuid.safeParse(body.profileId).success?'/game/players/'+body.profileId+'?tab=comments':'/game/home?feed=broadcasts',303);
          if(route.kind==='quest'&&!wantsJson(request)&&error instanceof GameError&&error.code==='MISSING_EQUIPMENT'){ownerTelemetry?.reject(request,error.code);return reply.redirect('/game/quests/'+(request.params as {id:string}).id+'/requirements',303);}
          throw error;
        }
        if(route.kind==='quest_buy'&&!wantsJson(request))return reply.redirect('/game/quests/'+result.data!.questId+'/requirements?command='+result.commandId,303);
        if(recoverableAttack){
          if(result.rejection){
            const {code,message,status}=result.rejection;
            ownerTelemetry?.reject(request,code);
            return reply.code(status).send({commandId:result.commandId,status:'rejected',error:{code,message}});
          }
          return {commandId:result.commandId,battleId:result.battleId};
        }
        if (wantsJson(request)) return { ...result, state: await getState(db, request.realmSession!.account_id!,config) };
        if(route.kind==='tutorial')return reply.redirect((input.action==='skip'?'/game/home':'/game/tutorial')+'?command='+result.commandId,303);
        // Ordinary and bulk purchases return to their actual catalog item. The
        // saved receipt remains separately accessible; API responses are unchanged.
        if(route.kind==='buy'){
          const item=contentCatalog((await realmPolicy(db)).catalogId).items.find(i=>i.id===result.data?.itemId);
          const category=item?.category??(['weapon','armor','spell'].includes(String(result.data?.category))?String(result.data!.category):'weapon');
          return reply.redirect('/game/armory?category='+category+'&command='+result.commandId+(item?'#item-'+item.id:''),303);
        }
        if(route.kind==='land_buy'){
          const property=contentCatalog((await realmPolicy(db)).catalogId).properties.find(p=>p.id===result.data?.propertyId);
          return reply.redirect('/game/land?command='+result.commandId+(property?'#property-'+property.id:''),303);
        }
        if(route.kind==='comment')return reply.redirect('/game/players/'+result.data!.profileId+'?tab=comments&command='+result.commandId,303);
        if(route.kind==='social_report'||route.kind==='social_remove'){
          const location=result.data?.channel==='comment'&&result.data.profileId?'/game/players/'+result.data.profileId+'?tab=comments':'/game/home?feed=broadcasts';
          return reply.redirect(location+'&command='+result.commandId,303);
        }
        if(route.kind==='broadcast')return reply.redirect('/game/home?feed=broadcasts&command='+result.commandId,303);
        // A fixed destination only; existing Calling authorization/costs and
        // command idempotency remain in the shared command handler.
        if(route.kind==='profile'&&body.returnTo==='tutorial')return reply.redirect('/game/tutorial?command='+result.commandId,303);
        if(route.kind==='profile'&&body.returnTo==='home')return reply.redirect('/game/home?calling=1&command='+result.commandId+'#calling',303);
        return reply.redirect(result.battleId ? '/game/battles/' + result.battleId :
          '/game/' + destination[route.kind] + '?command=' + result.commandId +
          (destination[route.kind]==='armory' && ['weapon','armor','spell'].includes(String(result.data?.category)) ? '&category='+result.data!.category : '') +
          (route.kind==='skill'?'&tab=skills#skills':route.kind==='profile'?'#account':['invite','invite_code','accept','reject','remove'].includes(route.kind)?'&tab=dashboard':''), 303);
      });
    }
  }
  app.get('/game/notifications',{preHandler:requireAccount},async(request,reply)=>{const state=await getState(db,request.realmSession!.account_id!,config);return render(request,reply,'notifications',{title:'Your notifications',state,unread:await unreadNotificationPage(db,state.id,(request.query as {after?:string}).after)});});
  for(const path of ['/api/v1/notifications/read-all','/game/notifications/read-all'])app.post(path,{preHandler:requireAccount},async(request,reply)=>{const id=(await db.query('SELECT id FROM characters WHERE account_id=$1',[request.realmSession!.account_id!])).rows[0]!.id;const result=await applyReadBatch(db,id,asBody(request).batchId);return wantsJson(request)?result:reply.redirect('/game/notifications',303);});
  app.get('/api/v1/notifications',{preHandler:requireAccount},async request=>{
    const id=(await db.query('SELECT id FROM characters WHERE account_id=$1',[request.realmSession!.account_id!])).rows[0]!.id;
    return notificationSummary(db,id);
  });
  for(const url of ['/api/v1/notifications/read','/game/notifications/read'])app.post(url,{preHandler:requireAccount},async(request,reply)=>{
    const id=(await db.query('SELECT id FROM characters WHERE account_id=$1',[request.realmSession!.account_id!])).rows[0]!.id;
    const result=await acknowledgeNotifications(db,id,asBody(request).events);
    if(wantsJson(request))return result;
    const destination=asBody(request).returnTo;
    return reply.redirect(typeof destination==='string'&&(destination==='/game/bounties'||destination==='/game/profile?tab=comments'||destination==='/game/army?tab=dashboard'||/^\/game\/battles\/[a-f0-9-]{36}$/.test(destination))?destination:'/game/home',303);
  });
  app.get('/api/v1/me', { preHandler: requireAccount }, async request => {
    const state=await getState(db,request.realmSession!.account_id!,config);
    const counts=(request.query as {bounties?:string}).bounties==='1'?await activeBountyCount(db,new Date(state.serverTime),config.developmentBotsEnabled&&config.developmentBotBountiesEnabled,config.developmentBotsEnabled):undefined;
    return {state,sound:await soundPreferences(db,state.id),csrfToken:request.realmSession!.csrf_token,rulesetId:alpha.id,...(counts?{bounties:counts}:{})};
  });
  app.get('/api/v1/opponents', { preHandler: requireAccount }, async request => {
    const state = await getState(db, request.realmSession!.account_id!,config);
    return listOpponents(db,state.id,(request.query as {after?:string}).after,config.developmentBotsEnabled,config.developmentBotRecruitmentEnabled,(request.query as {rotation?:unknown}).rotation);
  });
  app.get('/api/v1/bounties/quote',{preHandler:requireAccount},async request=>{
    const query=z.object({targetCharacterId:uuid,amount:z.coerce.number().int().min(bountyRules.minimum).max(bountyRules.maximum)}).safeParse(request.query);
    if(!query.success)throw new GameError('INVALID_COMMAND','Choose a whole bounty amount between 1 and 10,000 gold.');
    const state=await getState(db,request.realmSession!.account_id!,config);
    return {quote:await bountyQuote(db,state.id,query.data.targetCharacterId,query.data.amount,new Date(state.serverTime),config.developmentBotBountiesEnabled)};
  });
  app.get('/api/v1/bounties',{preHandler:requireAccount},async request=>{
    const state=await getState(db,request.realmSession!.account_id!,config);return loadBountyBoard(db,state.id,config.developmentBotBountiesEnabled);
  });
  app.get('/api/v1/players/:id',{preHandler:requireAccount},async request=>{
    const id=(request.params as {id:string}).id.toLowerCase();if(!uuid.safeParse(id).success)throw new GameError('CHARACTER_NOT_FOUND','That warrior was not found.',404);
    return {character:await publicProfile(db,id,config)};
  });
  app.get('/api/v1/players/:id/combat',{preHandler:requireAccount},async request=>{
    const id=(request.params as {id:string}).id.toLowerCase();if(!uuid.safeParse(id).success)throw new GameError('CHARACTER_NOT_FOUND','That warrior was not found.',404);
    const state=await getState(db,request.realmSession!.account_id!,config);
    const requested=(request.query as {bountyId?:unknown}).bountyId;
    if(requested!==undefined&&!uuid.safeParse(requested).success)throw new GameError('BOUNTY_HUNT_UNAVAILABLE','Invalid bounty contract.',409);
    const hunt=typeof requested==='string'?await bountyHuntAvailability(db,state.id,id,requested,new Date(state.serverTime),config.developmentBotsEnabled&&config.developmentBotBountiesEnabled,config.developmentBotsEnabled):null;
    const combat=attackAvailability(state,await publicProfile(db,id,config),config.developmentBotsEnabled,!!hunt?.allowed);
    return {combatTarget:hunt&&!hunt.allowed?{...combat,allowed:false,eligible:false,reason:hunt.reason}:{...combat,...(hunt?{bountyId:hunt.bountyId}:{})},state};
  });
  app.get('/api/v1/players/:id/tales',{preHandler:requireAccount},async request=>{
    const id=(request.params as {id:string}).id.toLowerCase();if(!uuid.safeParse(id).success)throw new GameError('CHARACTER_NOT_FOUND','That warrior was not found.',404);
    const state=await getState(db,request.realmSession!.account_id!,config);
    await publicProfile(db,id,config);
    return battleTales(db,id,state.id,(request.query as {after?:string}).after);
  });
  app.get('/api/v1/feed',{preHandler:requireAccount},async request=>{
    const state=await getState(db,request.realmSession!.account_id!,config);const query=request.query as {feed?:string;after?:string};
    return activityFeed(db,state.id,feedCategory(query.feed),query.after);
  });
  app.get('/api/v1/land', { preHandler: requireAccount }, async request => {
    const state = await getState(db, request.realmSession!.account_id!,config);
    return { land: state.land, economy:state.economy, gold: state.gold, serverTime: state.serverTime, state };
  });
  app.get('/api/v1/battles/:id', { preHandler: requireAccount }, async request => {
    const id = (request.params as {id:string}).id;
    if (!uuid.safeParse(id).success) throw new GameError('BATTLE_NOT_FOUND', 'That battle was not found.', 404);
    const battle = await getBattle(db, request.realmSession!.account_id!, id);
    return { battle: battle.result };
  });

  app.setNotFoundHandler(async (request, reply) => {
    if (wantsJson(request)) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'That route does not exist.' } });
    return render(request, reply.code(404), 'error', { title: 'Page not found', error: 'That road does not lead anywhere. Return to the realm.' });
  });
  app.setErrorHandler(async (error, request, reply) => {
    const known = error instanceof GameError;
    if(known&&[400,409,422,429].includes(error.status))ownerTelemetry?.reject(request,error.code);
    const reportedStatus = (error as { statusCode?: number }).statusCode;
    const status = known ? error.status : (reportedStatus && reportedStatus < 500 ? reportedStatus : 500);
    const message = known ? error.message : status === 429 ? 'Too many actions. Wait a moment and try again.' :
      status < 500 ? 'The request could not be read. Reload the page and try again.' : 'The realm could not complete that request. Please try again.';
    if (request.routeOptions.url === passwordRecoveryPath) {
      const code = known ? error.code : status === 429 ? 'AUTHENTICATION_THROTTLED' : 'REQUEST_FAILED';
      request.log.warn({event:'owner_password_recovery_failed',code,status}, 'Password recovery request failed');
      return reply.header('Referrer-Policy','no-referrer').code(status).send({error:{code,message}});
    }
    if (status >= 500) app.log.error({ err: error }, 'Request failed');
    if (wantsJson(request)) return reply.code(status).send({ error: { code: known ? error.code : 'REQUEST_FAILED', message } });
    try {
      const path = request.url.split('?')[0];
      if (known && !request.realmSession?.account_id && request.realmSession?.csrf_token && (path === '/register' || path === '/login')) {
        const body = asBody(request);
        const authMode = path === '/register' ? 'register' : 'login';
        return await render(request, reply.code(status), 'auth', {
          authMode, title: authMode === 'register' ? 'Raise your banner' : 'Enter the realm', error: message,
          formValues: { username: typeof body.username === 'string' ? body.username.slice(0, 24) : '',
            name: typeof body.name === 'string' ? body.name.slice(0, 192) : '' },
        });
      }
      return await render(request, reply.code(status), 'error', { title: 'Action not completed', error: message,soundEvent:uuid.safeParse(asBody(request).commandId).success?{id:asBody(request).commandId,cue:'error'}:null });
    }
    catch { return reply.code(status).type('text/plain').send(message); }
  });
  await app.ready();
  return app;
}
