// Matched to NetChat's real Firestore schema & Spark free-plan limits.

export const ADMIN_CONFIG = Object.freeze({
  ownerUid: "2zCkfmB5LWRLPsib8PhyJ8Mgif22",

  roles: Object.freeze({
    OWNER: "owner",
    MODERATOR: "moderator",
    SUPPORT_AGENT: "support_agent",
  }),

  collections: Object.freeze({
    // Existing NetChat collections
    users: "user",
    chats: "chats",
    messagesSubcollection: "messages",
    communities: "communities",
    userReports: "reports",
    supportTickets: "supportRequests",

    // Administration collections
    adminRoles: "adminRoles",
    investigations: "investigations",
    moderationActions: "moderationActions",
    supportReplies: "supportReplies",
    broadcasts: "broadcasts",
    broadcastDeliveries: "broadcastDeliveries",
    officialMessages: "officialMessages",
    adminNotifications: "adminNotifications",
    adminAuditLogs: "adminAuditLogs",
  }),

  userFields: Object.freeze({
    displayName: ["userFullname", "displayName", "name"],
    username: ["username", "handle"],
    netchatNumber: ["netChatID", "netchatNumber"],
    email: ["userEmail", "email"],
    emailVerified: ["emailVerified", "isVerified"],
    createdAt: ["createdAt", "joinedAt"],
    lastActiveAt: ["lastSeen", "lastActiveAt", "updatedAt"],
    isOnline: ["isOnline", "online"],
    accountStatus: ["accountStatus", "status"],
  }),

  limits: Object.freeze({
    defaultPageSize: 20,
    maxPageSize: 50,
    overviewRecentLimit: 5,
    analyticsSampleLimit: 100,
    defaultBroadcastBatchSize: 25,
    maxBroadcastBatchSize: 50,
  }),

  cloudinary: Object.freeze({
    cloudName: "",
    uploadPreset: "",
  }),
});
