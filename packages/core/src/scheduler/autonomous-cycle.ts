import { getSupabaseClient } from '../db/client.js';
import { decryptPageToken } from '../facebook/tokens.js';
import { FacebookPublisher, PhotoInput, computePostContentHash } from '../facebook/publisher.js';
import { ContentProfile } from '../validation/schemas.js';
import { reconcileScheduledPosts, ReconciliationSummary } from './reconciler.js';
import { calculateNextSlots, PageScheduleConfig } from './slot-planner.js';
import { runGenerationPipeline, resolveEffectiveModel } from '../pipeline/generation-pipeline.js';
import { rasterizeHeadlineCardToJpeg } from '../pipeline/headline-renderer.js';
import { decrypt } from '../crypto/encryption.js';
import { runDailyContentResearch } from '../topics/daily-research.js';
import { generateTopicKey } from '../topics/dedup.js';
import {
  GoogleDriveClient,
  parseServiceAccountKey,
  extractDriveFolderId,
} from '../library/drive-client.js';

async function getDriveClientForWorker(
  supabase: any,
  folderId: string,
  postedFolderId?: string
): Promise<GoogleDriveClient | null> {
  try {
    const { data: setting } = await supabase
      .from('settings')
      .select('value')
      .eq('key', 'google_drive_service_account')
      .maybeSingle();
    if (!setting || !setting.value?.encrypted_key) return null;
    const decryptedRaw = decrypt(setting.value.encrypted_key);
    const creds = parseServiceAccountKey(decryptedRaw);
    return new GoogleDriveClient({
      credentials: creds,
      libraryFolderId: folderId,
      postedFolderId: postedFolderId || undefined,
    });
  } catch (err: any) {
    console.warn('[Autonomous Worker] Could not create Drive client:', err.message);
    return null;
  }
}

export interface AutonomousCycleOptions {
  now?: Date;
  forceSlotGeneration?: boolean; // if true, will generate for the next upcoming slot even if > 45m away
  targetPageId?: string;
  leadWindowMinutes?: number; // default 45 minutes (covers T-30m with cron jitter)
}

export interface GeneratedPostSummary {
  postId: string;
  pageId: string;
  pageName: string;
  title: string;
  status: string;
  scheduledFor: string;
  fbPostId?: string | null;
  fbPermalink?: string | null;
  qaScore?: number;
}

export interface AutonomousCycleResult {
  executed: boolean;
  message: string;
  reconciled: ReconciliationSummary | null;
  duePublishedCount: number;
  generatedPosts: GeneratedPostSummary[];
  errors: string[];
}

/**
 * Executes a full autonomous posting cycle:
 * 1. Reconciles posts previously scheduled on Facebook (marks published with permalinks).
 * 2. Publishes any due posts stored as scheduled in DB.
 * 3. Identifies upcoming slots for live pages (~30 minutes prior to slot time).
 * 4. Generates content via the unified 7-stage pipeline and schedules on Facebook.
 */
export async function runAutonomousCycle(
  options: AutonomousCycleOptions = {}
): Promise<AutonomousCycleResult> {
  const supabase = getSupabaseClient();
  if (!supabase) {
    return {
      executed: false,
      message: 'Supabase client unavailable',
      reconciled: null,
      duePublishedCount: 0,
      generatedPosts: [],
      errors: ['Supabase client unavailable'],
    };
  }

  const now = options.now || new Date();
  const leadWindowMinutes = options.leadWindowMinutes ?? 45;
  const errors: string[] = [];
  const generatedPosts: GeneratedPostSummary[] = [];
  let duePublishedCount = 0;

  console.log(`[Autonomous Worker] Starting cycle at ${now.toISOString()} (Lead window: ${leadWindowMinutes}m)...`);

  // =========================================================================
  // STEP 1: Reconcile Facebook Scheduled Posts
  // =========================================================================
  let reconciliationSummary: ReconciliationSummary | null = null;
  try {
    reconciliationSummary = await reconcileScheduledPosts(supabase, { nowMs: now.getTime() });
    if (reconciliationSummary.publishedCount > 0) {
      console.log(`[Autonomous Worker] Reconciled ${reconciliationSummary.publishedCount} post(s) as published on Facebook.`);
    }
  } catch (recErr: any) {
    const msg = `Reconciliation error: ${recErr?.message || String(recErr)}`;
    console.warn(`[Autonomous Worker] ${msg}`);
    errors.push(msg);
  }

  // =========================================================================
  // STEP 2: Publish Due Pre-Generated Posts LIVE (no FB scheduling)
  // =========================================================================
  try {
    const dueCutoff = new Date(now.getTime() + 2 * 60000).toISOString();
    const { data: duePosts, error: dueErr } = await supabase
      .from('posts')
      .select('id, page_id, title, caption, scheduled_for, composed_image_path, raw_image_path, pages(fb_page_id, fb_page_token, token_status, active)')
      .eq('status', 'scheduled')
      .lte('scheduled_for', dueCutoff)
      .limit(20);

    if (!dueErr && duePosts && duePosts.length > 0) {
      const publisher = new FacebookPublisher();
      for (const dp of duePosts) {
        const pageData = (dp as any).pages;
        if (
          !pageData?.fb_page_token ||
          pageData.token_status === 'revoked' ||
          pageData.active === false
        ) {
          continue;
        }

        try {
          let rawToken = pageData.fb_page_token;
          if (rawToken && rawToken.includes(':') && rawToken.split(':').length === 3) {
            rawToken = decryptPageToken(rawToken);
          }
          const imagePath = (dp as any).composed_image_path || (dp as any).raw_image_path || '';
          let photoInput: PhotoInput | undefined;
          if (typeof imagePath === 'string' && imagePath.startsWith('data:image/')) {
            const commaIdx = imagePath.indexOf(',');
            if (commaIdx > 0) {
              photoInput = {
                buffer: Buffer.from(imagePath.slice(commaIdx + 1), 'base64'),
                filename: 'live_post.jpg',
              };
            }
          } else if (typeof imagePath === 'string' && (imagePath.startsWith('http://') || imagePath.startsWith('https://'))) {
            photoInput = { url: imagePath, filename: 'live_post.jpg' };
          }

          if (!photoInput) {
            console.warn(`[Autonomous Worker] Due post ${dp.id} ('${dp.title}') is missing image data. Moving to pending_review to prevent text-only post.`);
            await supabase
              .from('posts')
              .update({ status: 'pending_review', review_state: 'pending' })
              .eq('id', dp.id);
            continue;
          }

          const pubRes = await publisher.publishFeedPost(
            pageData.fb_page_id,
            rawToken,
            {
              message: dp.caption,
              photo: photoInput,
              published: true,
            }
          );

          await supabase
            .from('posts')
            .update({
              status: 'published',
              fb_post_id: pubRes.postId,
              fb_permalink: pubRes.permalinkUrl,
              published_at: new Date().toISOString(),
            })
            .eq('id', dp.id);

          duePublishedCount++;
          console.log(`[Autonomous Worker] Published due post '${dp.title}' LIVE to Facebook page ${pageData.fb_page_id}.`);
        } catch (postErr: any) {
          console.warn(`[Autonomous Worker] Failed publishing due post ${dp.id}:`, postErr?.message);
          errors.push(`Due post ${dp.id} publish error: ${postErr?.message}`);
        }
      }
    }
  } catch (dueCheckErr: any) {
    console.warn('[Autonomous Worker] Due posts check error:', dueCheckErr?.message);
  }

  // =========================================================================
  // STEP 3: Scan Live Pages and Pre-Generate Posts (~30m before slot)
  // =========================================================================
  try {
    let pagesQuery = supabase.from('pages').select('*');
    if (options.targetPageId) {
      pagesQuery = pagesQuery.eq('id', options.targetPageId);
    }

    const { data: allPages, error: pagesErr } = await pagesQuery;
    if (pagesErr) {
      throw new Error(`Failed to query pages: ${pagesErr.message}`);
    }

    // Filter active and live pages: strictly require active === true AND schedule.is_live !== false
    const livePages = (allPages || []).filter((p) => {
      if (p.active !== true) return false;
      if (p.schedule && (p.schedule.is_live === false || p.schedule.active === false)) return false;
      const isTokenOk = p.fb_page_token && p.token_status !== 'revoked' && p.token_status !== 'inaccessible';
      return isTokenOk;
    });

    console.log(`[Autonomous Worker] Found ${livePages.length} active live page(s) to evaluate.`);

    for (const page of livePages) {
      try {
        const sched = page.schedule || {};
        const rawTimes: string[] = (Array.isArray(sched.postingTimes) && sched.postingTimes.length > 0)
          ? sched.postingTimes
          : (Array.isArray(sched.times) && sched.times.length > 0 ? sched.times : []);

        const postingTimes: string[] = rawTimes
          .filter((t: any) => typeof t === 'string' && t.includes(':'))
          .sort();

        const postsPerDay = postingTimes.length > 0 ? postingTimes.length : (sched.postsPerDay || 0);

        if (postingTimes.length === 0 || postsPerDay === 0) {
          console.log(`[Autonomous Worker] Page "${page.name}" (${page.id}) has no scheduled posting times configured. Skipping autonomous slot planning.`);
          continue;
        }

        const timezone = sched.timezone || 'America/New_York';
        const minGapMinutes = sched.minGapMinutes || 30;
        const activeDays = sched.daysOfWeek || [1, 2, 3, 4, 5, 6, 7];

        const scheduleConfig: PageScheduleConfig = {
          active: true,
          is_live: true,
          postsPerDay,
          postingTimes,
          timezone,
          daysOfWeek: activeDays,
          minGapMinutes,
          mode: sched.mode || 'fixed',
        };

        // Load active providers with decrypted keys for multi-provider failover
        let activeProvidersWithKeys: any[] = [];
        try {
          let pQuery: any = supabase.from('providers').select('*');
          if (typeof pQuery.order === 'function') {
            pQuery = pQuery.order('priority', { ascending: true });
          }
          const { data: dbProviders } = await pQuery;
          let kQuery: any = supabase.from('provider_keys').select('*');
          if (typeof kQuery.eq === 'function') {
            kQuery = kQuery.eq('status', 'active');
          }
          const { data: dbKeys } = await kQuery;

          activeProvidersWithKeys = (dbProviders || [])
            .filter((p: any) => p.active !== false)
            .map((p: any) => {
              const matchingKey = (dbKeys || []).find((k: any) => k.provider_id === p.id);
              let decryptedKey: string | undefined;
              if (matchingKey && matchingKey.key_encrypted) {
                try {
                  decryptedKey = decrypt(matchingKey.key_encrypted);
                } catch (_) { }
              }
              return {
                id: p.id,
                name: p.name,
                kind: p.kind || p.adapter_kind,
                chain_type: p.config?.chain_type || (p as any).chain_type,
                model_name: resolveEffectiveModel(p, 'text'),
                priority: p.priority || 1,
                base_url: p.base_url,
                config: p.config,
                apiKey: decryptedKey,
                keyMasked: matchingKey?.key_masked,
              };
            });
        } catch (pLoadErr) {
          console.warn('[Autonomous Worker] Could not load provider keys:', pLoadErr);
        }

        // Run Daily Content Research once per day or when topic queue is below target count (FULL AI mode only)
        const pageMode = page.content_source_mode || page.overrides?.content_source_mode || 'full_ai';
        if (pageMode !== 'excel_library' && pageMode !== 'excel_direct') {
          try {
            await runDailyContentResearch({
              page,
              supabase,
              activeProviders: activeProvidersWithKeys,
              force: false,
            });
          } catch (resErr: any) {
            console.warn(`[Autonomous Worker] Daily research warning for '${page.name}':`, resErr?.message || resErr);
          }
        }

        // Calculate upcoming slots: scan starting 2 hours in the past to catch any missed unfulfilled slot from today,
        // and looking ahead to capture slots within the pre-generation window (~30m before slot time)
        const scanStartDate = new Date(now.getTime() - 120 * 60000);
        const upcomingSlots = calculateNextSlots({ ...scheduleConfig, minLeadMinutes: 0 } as any, scanStartDate, 15);
        if (upcomingSlots.length === 0) {
          continue;
        }

        // Determine if any slot falls within the pre-generation or recovery window
        // Window: slot is within [now - 120m, now + effectiveLeadMinutes]
        const pageLeadHours = sched.leadTimeHours !== undefined ? Number(sched.leadTimeHours) : 24;
        const pageLeadMinutes = pageLeadHours > 0 ? pageLeadHours * 60 : 24 * 60;
        const effectiveLeadMinutes = options.leadWindowMinutes ?? pageLeadMinutes;

        for (let i = 0; i < upcomingSlots.length; i++) {
          const slot = upcomingSlots[i];
          const diffMs = slot.getTime() - now.getTime();
          const diffMinutes = diffMs / 60000;

          // Eligible if within the window, OR if forceSlotGeneration is requested on the earliest upcoming slot
          const isNextSlot = i === 0;
          const isInPreGenWindow = diffMinutes <= effectiveLeadMinutes && diffMinutes >= -120;
          const isEligible = isInPreGenWindow || (options.forceSlotGeneration && isNextSlot);

          if (!isEligible) {
            continue;
          }

          // Check if post already exists for this slot (within 25 minute tolerance)
          const windowStart = new Date(slot.getTime() - 25 * 60000).toISOString();
          const windowEnd = new Date(slot.getTime() + 25 * 60000).toISOString();

          const { data: existingPosts } = await supabase
            .from('posts')
            .select('id, status, scheduled_for')
            .eq('page_id', page.id)
            .gte('scheduled_for', windowStart)
            .lte('scheduled_for', windowEnd)
            .not('status', 'in', '("failed","skipped")')
            .limit(1);

          if (existingPosts && existingPosts.length > 0) {
            console.log(`[Autonomous Worker] Slot at ${slot.toISOString()} for '${page.name}' already fulfilled by post ${existingPosts[0].id}.`);
            continue;
          }

          console.log(
            `[Autonomous Worker] Generating post for '${page.name}' for slot ${slot.toISOString()} (T${diffMinutes >= 0 ? '-' : '+'}${Math.abs(Math.round(diffMinutes))}m)...`
          );

          // Pop next pending researched topic from queue ONLY if in full_ai mode
          let chosenQueueItem: any = null;
          let queueItemId: string | null = null;
          if (pageMode !== 'excel_library' && pageMode !== 'excel_direct') {
            try {
              const { data: qRows } = await supabase
                .from('topic_queue_items')
                .select('*')
                .eq('page_id', page.id)
                .eq('status', 'pending')
                .order('sort_order', { ascending: true })
                .limit(1);

              if (qRows && qRows.length > 0) {
                queueItemId = qRows[0].id;
                try {
                  chosenQueueItem = JSON.parse(qRows[0].text);
                } catch (_) {
                  chosenQueueItem = {
                    title: qRows[0].text,
                    category: qRows[0].category,
                  };
                }
              }
            } catch (qErr: any) {
              console.warn('[Autonomous Worker] Could not fetch next pending topic queue item:', qErr?.message || qErr);
            }
          }

          // Resolve content profile
          let profile: ContentProfile | null = null;
          if (page.profile_id) {
            const { data: pRow } = await supabase
              .from('content_profiles')
              .select('*')
              .eq('id', page.profile_id)
              .maybeSingle();
            if (pRow) profile = pRow;
          }

          if (!profile && page.niche) {
            const { data: pRows } = await supabase
              .from('content_profiles')
              .select('*')
              .ilike('niche', `%${page.niche}%`)
              .limit(1);
            if (pRows && pRows.length > 0) {
              profile = pRows[0];
            }
          }

          // Check for Content Library items (Excel + Image Library Mode)
          let chosenLibraryItem: any = null;
          let libraryImageBuf: Buffer | undefined;
          let matchedAssetRecord: any = null;

          const contentSourceMode =
            page.content_source_mode || page.overrides?.content_source_mode || 'full_ai';

          if (contentSourceMode === 'excel_library' || contentSourceMode === 'excel_direct' || contentSourceMode === 'hybrid') {
            try {
              let { data: libItems } = await supabase
                .from('library_items')
                .select('*')
                .eq('page_id', page.id)
                .in('status', ['matched', 'qa_passed', 'scheduled', 'pending'])
                .order('row_index', { ascending: true })
                .limit(10);

              if (libItems && libItems.length > 0) {
                // Prioritize matching planned_slot within 30 min, else take earliest pending/matched
                chosenLibraryItem =
                  libItems.find(
                    (li: any) =>
                      li.planned_slot &&
                      Math.abs(new Date(li.planned_slot).getTime() - slot.getTime()) <= 30 * 60000
                  ) || libItems[0];

                matchedAssetRecord = chosenLibraryItem.library_assets || null;
                if (!matchedAssetRecord && chosenLibraryItem.matched_asset_id) {
                  const { data: assetData } = await supabase
                    .from('library_assets')
                    .select('*')
                    .eq('id', chosenLibraryItem.matched_asset_id)
                    .maybeSingle();
                  matchedAssetRecord = assetData;
                }

                if (matchedAssetRecord?.drive_file_id) {
                  try {
                    const { data: libRec } = await supabase
                      .from('content_libraries')
                      .select('drive_folder_id, posted_folder_id')
                      .eq('id', chosenLibraryItem.library_id)
                      .maybeSingle();
                    const driveClient = await getDriveClientForWorker(
                      supabase,
                      libRec?.drive_folder_id || 'UNKNOWN',
                      libRec?.posted_folder_id || undefined
                    );
                    if (driveClient) {
                      libraryImageBuf = await driveClient.downloadFileBuffer(matchedAssetRecord.drive_file_id);
                    }
                  } catch (dlEx: any) {
                    console.warn('[Autonomous Worker] Could not download Drive image:', dlEx?.message);
                  }
                } else if (matchedAssetRecord?.storage_path) {
                  try {
                    const { data: dlData, error: dlErr } = await supabase.storage
                      .from('library-images')
                      .download(matchedAssetRecord.storage_path);
                    if (dlData && !dlErr) {
                      libraryImageBuf = Buffer.from(await dlData.arrayBuffer());
                    }
                  } catch (dlEx) {
                    console.warn('[Autonomous Worker] Could not download library image:', dlEx);
                  }
                }
              }
            } catch (libQueryErr: any) {
              console.warn('[Autonomous Worker] Library query error:', libQueryErr?.message);
            }

            if ((contentSourceMode === 'excel_library' || contentSourceMode === 'excel_direct') && (!chosenLibraryItem || !libraryImageBuf)) {
              if (chosenLibraryItem) {
                try {
                  await supabase
                    .from('library_items')
                    .update({
                      status: 'failed',
                      rejection_reason: 'Missing or failed Drive/Storage image download. Text-only posting is strictly blocked.',
                      updated_at: new Date().toISOString(),
                    })
                    .eq('id', chosenLibraryItem.id);
                } catch { }
              }
              console.warn(
                `[Autonomous Worker] Page '${page.name}' in excel_library mode has no valid matched library image. Refusing text-only posting.`
              );
              errors.push(
                `Page '${page.name}' in excel_library mode has no valid matched library item with image.`
              );
              continue;
            }
          }

          // Prepare effective page with overrides
          const pageWithOverrides = {
            ...page,
            ...(page.overrides || {}),
            custom_niche: page.custom_niche || page.overrides?.custom_niche || null,
            custom_caption_prompt: page.custom_caption_prompt || page.overrides?.custom_caption_prompt || null,
            custom_caption_prompt_mode: page.custom_caption_prompt_mode || page.overrides?.custom_caption_prompt_mode || 'replace',
            custom_image_prompt: page.custom_image_prompt || page.overrides?.custom_image_prompt || null,
            custom_image_prompt_mode: page.custom_image_prompt_mode || page.overrides?.custom_image_prompt_mode || 'replace',
            publishing_mode: page.publishing_mode || 'auto',
            content_source_mode: contentSourceMode,
          };

          // Run unified 7-stage generation pipeline with multi-provider failover
          const pipelineResult = await runGenerationPipeline({
            page: pageWithOverrides,
            profile: profile || undefined,
            activeProviders: activeProvidersWithKeys,
            userTopic: chosenLibraryItem?.content_idea || chosenQueueItem?.title,
            queueItem: chosenLibraryItem ? undefined : chosenQueueItem,
            libraryItem: chosenLibraryItem
              ? {
                  id: chosenLibraryItem.id,
                  contentIdea: chosenLibraryItem.content_idea,
                  caption: chosenLibraryItem.custom_fields?.caption || chosenLibraryItem.caption || undefined,
                  customFields: chosenLibraryItem.custom_fields || {},
                  category: chosenLibraryItem.category,
                  imageIdea: chosenLibraryItem.image_idea,
                  imagePrompt: chosenLibraryItem.image_prompt,
                  imageFileName: chosenLibraryItem.image_filename_hint,
                  teaserSeed: chosenLibraryItem.teaser_seed,
                  hiddenClue: chosenLibraryItem.hidden_clue,
                  keyFacts: chosenLibraryItem.key_facts || [],
                  sourceLinks: chosenLibraryItem.source_links || [],
                }
              : undefined,
            libraryImageBuffer: libraryImageBuf,
            isTestRun: false,
          });

          if (!pipelineResult.success) {
            const failMsg = `Pipeline generation failed for '${page.name}': ${pipelineResult.error || 'Unknown error'}`;
            console.warn(`[Autonomous Worker] ${failMsg}`);
            errors.push(failMsg);
            continue;
          }

          // Stage 7: Pre-Generation Queueing & Live-Only Publishing (NEVER schedule on Facebook)
          let postStatus: 'scheduled' | 'published' | 'pending_review' = 'scheduled';
          let fbPostId: string | null = null;
          let fbPermalink: string | null = null;
          const contentHash = computePostContentHash(pipelineResult.caption);

          const publishingMode = page.publishing_mode || 'auto';
          const requiresReview =
            publishingMode === 'review' ||
            (publishingMode === 'hybrid' && (
              pipelineResult.requires_human_review ||
              (pipelineResult.qaScore ?? 0) < (page.hybrid_min_score || 80)
            ));

          if (requiresReview) {
            postStatus = 'pending_review';
          } else {
            // Prepare image buffer for either internal queue or immediate live publish
            try {
              const publisher = new FacebookPublisher();
              let rawToken = page.fb_page_token;
              if (rawToken && rawToken.includes(':') && rawToken.split(':').length === 3) {
                rawToken = decryptPageToken(rawToken);
              }

              // 1. Primary photo: 1080x1350 composed card or raw library image
              let photoBuffer: Buffer | undefined =
                (pipelineResult as any).compositeJpegBuffer ||
                (pipelineResult as any).rawImageBuffer;

              if (!photoBuffer && (pipelineResult as any).svgXml) {
                try {
                  photoBuffer = await rasterizeHeadlineCardToJpeg(
                    (pipelineResult as any).renderedCard || (pipelineResult as any).svgXml,
                    95,
                    {
                      imageBuffer: (pipelineResult as any).rawImageBuffer,
                      imageUrl: (pipelineResult as any).thumbnailUrl,
                    }
                  );
                } catch (rErr) {
                  console.warn('[Autonomous Worker] Rasterizing SVG card to JPEG buffer failed:', rErr);
                }
              }

              // Fallback: extract buffer from compositeImageUrl or thumbnailUrl if available
              if (!photoBuffer) {
                const dataUri =
                  (pipelineResult.compositeImageUrl?.startsWith('data:image/') ? pipelineResult.compositeImageUrl : null) ||
                  ((pipelineResult as any).thumbnailUrl?.startsWith('data:image/') ? (pipelineResult as any).thumbnailUrl : null);
                if (dataUri) {
                  try {
                    const parts = dataUri.split(',');
                    photoBuffer = Buffer.from(parts[1], 'base64');
                  } catch (_) { }
                }
              }

              // Verify photoBuffer entropy: only for full AI generated images, never discard user curated Drive photos
              if (contentSourceMode !== 'excel_library' && contentSourceMode !== 'excel_direct' && photoBuffer && photoBuffer.length > 500) {
                try {
                  const sharpMod = (await import('sharp')).default;
                  const meta = await sharpMod(photoBuffer).metadata();
                  const w = meta.width || 1080;
                  const h = meta.height || 1350;
                  const topHalf = await sharpMod(photoBuffer)
                    .extract({ left: 0, top: 0, width: w, height: Math.round(h * 0.5) })
                    .stats();
                  const avgStdev = topHalf.channels.map((c: any) => c.stdev).reduce((a: number, b: number) => a + b, 0) / (topHalf.channels.length || 1);
                  if (avgStdev < 1.0 && publishingMode !== 'auto') {
                    console.warn(`[Autonomous Worker] Composed card upper area is completely black (entropy ${avgStdev.toFixed(2)}). Refusing to publish black visual. Routing to Review Inbox.`);
                    photoBuffer = undefined;
                  }
                } catch (entropyErr) {
                  console.warn('[Autonomous Worker] Could not verify photo entropy:', entropyErr);
                }
              }

              const photoInput: PhotoInput | undefined = photoBuffer
                ? {
                  buffer: photoBuffer,
                  filename: 'composed_card.jpg',
                }
                : undefined;

              // RULE D.6: If composed card is missing, NEVER publish uncomposed or text-only to Facebook! Route to Review Inbox.
              if (!photoInput) {
                console.warn('[Autonomous Worker] Composed headline card missing: Refusing to publish uncomposed post to Facebook. Routing to Review Inbox.');
                postStatus = 'pending_review';
                errors.push('failed: composed card missing - Refusing to publish uncomposed post to Facebook.');
              } else if (slot.getTime() <= now.getTime() + 2 * 60000) {
                // Posting time has arrived: push directly for LIVE post on Facebook (published: true, NO scheduling)
                const pubRes = await publisher.publishFeedPost(
                  page.fb_page_id,
                  rawToken,
                  {
                    message: pipelineResult.caption,
                    photo: photoInput,
                    published: true,
                  }
                );

                fbPostId = pubRes.postId;
                fbPermalink = pubRes.permalinkUrl || null;
                postStatus = 'published';
              } else {
                // Posting time is still in the future: store in internal Supabase queue ('scheduled') to be pushed LIVE at posting time
                postStatus = 'scheduled';
              }
            } catch (fbPubErr: any) {
              console.error(`[Autonomous Worker] Facebook live publish error:`, fbPubErr?.message || fbPubErr);
              postStatus = 'pending_review';
              errors.push(`Facebook publish failed: ${fbPubErr?.message || fbPubErr}`);
            }
          }

          // Insert into posts table in Supabase
          const postPayload = {
            page_id: page.id,
            fb_account_id: page.fb_account_id || null,
            title: pipelineResult.topic?.title || 'Daily Discovery',
            headline: (pipelineResult as any).headlinePanel?.headlineText || pipelineResult.topic?.title || '',
            headline_segments: (pipelineResult as any).headlineSegments || [],
            caption: pipelineResult.caption,
            caption_word_count: pipelineResult.caption.trim().split(/\s+/).length,
            status: postStatus,
            scheduled_for: slot.toISOString(),
            topic_key: pipelineResult.topic?.category || 'General',
            topic_title: pipelineResult.topic?.title || '',
            category: pipelineResult.topic?.category || '',
            qa_score: pipelineResult.qaScore,
            qa_result: pipelineResult.stages.find((st: any) => st.stage === 'qa_safety') || {},
            image_prompt: pipelineResult.imagePrompt || null,
            composed_image_path: pipelineResult.compositeImageUrl || pipelineResult.thumbnailUrl || null,
            raw_image_path: pipelineResult.thumbnailUrl || null,
            content_hash: contentHash,
            fb_post_id: fbPostId,
            fb_permalink: fbPermalink,
            published_at: postStatus === 'published' ? new Date().toISOString() : null,
            review_state: postStatus === 'pending_review' ? 'pending' : 'n/a',
            created_at: new Date().toISOString(),
          };

          let { data: insertedPost, error: insertErr } = await supabase
            .from('posts')
            .insert(postPayload)
            .select()
            .single();

          if (insertErr && (insertErr.message?.includes('headline_segments') || insertErr.message?.includes('schema cache'))) {
            const fallbackPayload = { ...postPayload };
            delete (fallbackPayload as any).headline_segments;
            const retryRes = await supabase
              .from('posts')
              .insert(fallbackPayload)
              .select()
              .single();
            insertedPost = retryRes.data;
            insertErr = retryRes.error;
          }

          if (insertErr) {
            console.error(`[Autonomous Worker] Failed to save post to Supabase: ${insertErr.message}`);
            errors.push(`Database error: ${insertErr.message}`);
          } else {
            console.log(
              `[Autonomous Worker] Successfully created & scheduled post '${insertedPost.title}' (${postStatus}) for ${slot.toISOString()}!`
            );

            // Cleanup library item & asset if library was used (Excel + Image Library Mode)
            if (chosenLibraryItem) {
              try {
                if (matchedAssetRecord?.drive_file_id) {
                  try {
                    const { data: libRec } = await supabase
                      .from('content_libraries')
                      .select('drive_folder_id, posted_folder_id, after_publish_action')
                      .eq('id', chosenLibraryItem.library_id)
                      .maybeSingle();

                    const action = libRec?.after_publish_action || 'move_to_posted';
                    const driveClient = await getDriveClientForWorker(
                      supabase,
                      libRec?.drive_folder_id || 'UNKNOWN',
                      libRec?.posted_folder_id || undefined
                    );

                    if (driveClient) {
                      if (action === 'move_to_posted') {
                        let postedFolder = libRec?.posted_folder_id;
                        if (!postedFolder) {
                          postedFolder = await driveClient.getOrCreatePostedFolder(libRec?.drive_folder_id);
                          await supabase
                            .from('content_libraries')
                            .update({ posted_folder_id: postedFolder })
                            .eq('id', chosenLibraryItem.library_id);
                        }
                        await driveClient.moveFile(
                          matchedAssetRecord.drive_file_id,
                          libRec?.drive_folder_id,
                          postedFolder
                        );
                      } else if (action === 'trash') {
                        await driveClient.trashFile(matchedAssetRecord.drive_file_id);
                      }
                    }
                  } catch (driveCleanErr: any) {
                    console.warn('[Autonomous Worker] Drive publish action error:', driveCleanErr?.message);
                  }

                  if (matchedAssetRecord?.id) {
                    await supabase
                      .from('library_assets')
                      .update({
                        status: 'archived',
                        deleted_at: new Date().toISOString(),
                      })
                      .eq('id', matchedAssetRecord.id);
                  }
                } else if (matchedAssetRecord?.storage_path) {
                  await supabase.storage
                    .from('library-images')
                    .remove([matchedAssetRecord.storage_path]);
                  if (matchedAssetRecord?.id) {
                    await supabase
                      .from('library_assets')
                      .update({
                        status: 'image_deleted',
                        deleted_at: new Date().toISOString(),
                      })
                      .eq('id', matchedAssetRecord.id);
                  }
                }
                await supabase
                  .from('library_items')
                  .update({
                    status: 'published',
                    post_id: insertedPost.id,
                    updated_at: new Date().toISOString(),
                  })
                  .eq('id', chosenLibraryItem.id);

                if (chosenLibraryItem.library_id) {
                  const { data: libRec } = await supabase
                    .from('content_libraries')
                    .select('published_rows, total_rows')
                    .eq('id', chosenLibraryItem.library_id)
                    .single();
                  if (libRec) {
                    const newPub = (libRec.published_rows || 0) + 1;
                    const isExhausted = newPub >= (libRec.total_rows || 0);
                    await supabase
                      .from('content_libraries')
                      .update({
                        published_rows: newPub,
                        exhausted: isExhausted,
                        updated_at: new Date().toISOString(),
                      })
                      .eq('id', chosenLibraryItem.library_id);
                  }
                }
              } catch (cleanErr: any) {
                console.warn('[Autonomous Worker] Library cleanup warning:', cleanErr?.message);
              }
            }

            // Mark queue item as used
            if (queueItemId) {
              try {
                await supabase
                  .from('topic_queue_items')
                  .update({ status: 'used', used_at: new Date().toISOString() })
                  .eq('id', queueItemId);
              } catch (qUpdErr: any) {
                console.warn('[Autonomous Worker] Could not mark queue item as used:', qUpdErr?.message || qUpdErr);
              }
            }

            // Record in topic history
            try {
              const topicTitle = pipelineResult.topic?.title || insertedPost.title;
              await supabase.from('topic_history').insert({
                page_id: page.id,
                topic_key: generateTopicKey(topicTitle),
                title: topicTitle,
                category: pipelineResult.topic?.category || '',
                post_id: insertedPost.id,
                created_at: new Date().toISOString(),
              });
            } catch (_) { }

            // Record in audit log
            try {
              await supabase.from('audit_log').insert({
                page_id: page.id,
                action: 'autonomous_post_scheduled',
                status: 'success',
                details: {
                  postId: insertedPost.id,
                  slot: slot.toISOString(),
                  status: postStatus,
                  fbPostId,
                  qaScore: pipelineResult.qaScore,
                },
                created_at: new Date().toISOString(),
              });
            } catch (_) { }

            // Record provider daily quota usage dynamically based on providers actually used
            try {
              const todayStr = new Date().toISOString().slice(0, 10);
              const textProvId = (pipelineResult as any).usedTextProviderId || '11111111-1111-1111-1111-111111111101';
              const imgProvId = (pipelineResult as any).usedImageProviderId;
              const isExcelLib = contentSourceMode === 'excel_library' || contentSourceMode === 'excel_direct' || (page as any).content_source_mode === 'excel_library' || (page as any).content_source_mode === 'excel_direct';

              // Text generation provider
              const { data: textData } = await supabase
                .from('provider_usage_daily')
                .select('id, requests_count, tokens_count')
                .eq('provider_id', textProvId)
                .eq('date', todayStr)
                .maybeSingle();

              if (textData?.id) {
                await supabase
                  .from('provider_usage_daily')
                  .update({
                    requests_count: (textData.requests_count || 0) + 1,
                    tokens_count: (textData.tokens_count || 0) + (pipelineResult.tokensUsed || 1200),
                  })
                  .eq('id', textData.id);
              } else {
                await supabase.from('provider_usage_daily').insert({
                  provider_id: textProvId,
                  date: todayStr,
                  requests_count: 1,
                  tokens_count: pipelineResult.tokensUsed || 1200,
                });
              }

              // Image generation provider - strictly record only when an actual AI image provider was invoked
              if (!isExcelLib && imgProvId && imgProvId !== 'library') {
                const { data: imgData } = await supabase
                  .from('provider_usage_daily')
                  .select('id, requests_count')
                  .eq('provider_id', imgProvId)
                  .eq('date', todayStr)
                  .maybeSingle();

                if (imgData?.id) {
                  await supabase
                    .from('provider_usage_daily')
                    .update({
                      requests_count: (imgData.requests_count || 0) + 1,
                    })
                    .eq('id', imgData.id);
                } else {
                  await supabase.from('provider_usage_daily').insert({
                    provider_id: imgProvId,
                    date: todayStr,
                    requests_count: 1,
                    tokens_count: 0,
                  });
                }
              }
            } catch (_) { }

            generatedPosts.push({
              postId: insertedPost.id,
              pageId: page.id,
              pageName: page.name,
              title: insertedPost.title,
              status: postStatus,
              scheduledFor: slot.toISOString(),
              fbPostId,
              fbPermalink,
              qaScore: pipelineResult.qaScore,
            });
          }

          // Generated 1 post for this page, break to evaluate next page
          break;
        }
      } catch (pageErr: any) {
        console.warn(`[Autonomous Worker] Error processing page '${page.name}':`, pageErr?.message);
        errors.push(`Page '${page.name}' error: ${pageErr?.message}`);
      }
    }
  } catch (scanErr: any) {
    console.error('[Autonomous Worker] Error scanning pages:', scanErr?.message);
    errors.push(`Page scan error: ${scanErr?.message}`);
  }

  const summaryMsg = `Autonomous cycle finished: reconciled ${reconciliationSummary?.publishedCount ?? 0}, published due ${duePublishedCount}, generated & scheduled ${generatedPosts.length} post(s).`;
  console.log(`[Autonomous Worker] ${summaryMsg}`);

  return {
    executed: true,
    message: summaryMsg,
    reconciled: reconciliationSummary,
    duePublishedCount,
    generatedPosts,
    errors,
  };
}
