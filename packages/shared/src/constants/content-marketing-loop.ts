// Canonical source-item IDs and metadata for the Content Marketing Flow marketplace
// loop. The bundle is four agents (a lead, a researcher, an editor and a creator). Trigger,
// skill and view IDs are not listed as constants: triggers and skills are derived per actor
// via `triggerIdsForActor` / `skillIdsForActor` in
// apps/dev/src/lib/marketplace-loops/loop-data, and the views come from
// data/content-marketing-views.json.

export const CONTENT_MARKETING_ACTOR_LEAD = '80d2df13-f1c3-4f92-956e-8c49215b8e53'
export const CONTENT_MARKETING_ACTOR_RESEARCHER = 'dd756b23-0769-4d31-800c-5f06fa0ea040'
export const CONTENT_MARKETING_ACTOR_EDITOR = 'bc6cf3a2-3489-4909-b356-35e9cbb5fb3b'
export const CONTENT_MARKETING_ACTOR_CREATOR = 'fae7fb27-3b71-488e-9cac-ffecd709f4ee'

export const CONTENT_MARKETING_LOOP_SLUG = 'content-marketing-loop'
export const CONTENT_MARKETING_LOOP_NAME = 'Content Marketing Flow'
// 1.0.1: the marketplace description is one sentence; the long text moved to the flow body (CONTENT_MARKETING_LOOP_BODY).
// 1.0.3: the setup checklist and the flow body no longer send Facebook through a saved login; a Facebook post is handed to its account owner.
export const CONTENT_MARKETING_LOOP_VERSION = '1.0.3'
export const CONTENT_MARKETING_LOOP_USE_CASE = 'Marketing'
export const CONTENT_MARKETING_LOOP_BODY =
	"Runs your weekly social posts for LinkedIn, Instagram, Facebook and YouTube from idea to measured result. A researcher finds post angles every Sunday from what customers said and from your own work. A lead turns them into proposals, picks a post for every account and day of the coming week, and breaks each post into tasks. A creator writes the posts and simple images in each account's own voice and publishes what is due, and an editor checks every task and every finished post before its date. Two days and seven days after posting the lead reads the numbers, writes what to do more or less of, and a weekly briefing and Results page say what went out and what it earned. Three tabs show the calendar, the idea backlog and the results. Install it, then work through the setup checklist: name your posting accounts and their voice, and connect the posting channels (LinkedIn, YouTube and Instagram) and any analytics tool. Posting channels and analytics are not included in the bundle. Facebook posts, and posts for any channel that is not connected, are handed to their owner to post by hand."
