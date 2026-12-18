import {
  boolean,
  check,
  date,
  foreignKey,
  index,
  integer,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  time,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';

export const userRoleEnum = pgEnum('user_role', ['pelanggan', 'capster']);
export const queueStatusEnum = pgEnum('queue_status', [
  'Waiting',
  'In-Service',
  'Selesai',
  'Canceled',
  'Kedaluwarsa',
]);
export const bookingStatusEnum = pgEnum('booking_status', [
  'Booked',
  'In-Service',
  'Selesai',
  'Canceled',
]);
export const cancelReasonEnum = pgEnum('cancel_reason', [
  'manual',
  'otomatis',
  'capster_tidak_tersedia',
]);
export const sheetSyncStatusEnum = pgEnum('sheet_sync_status', [
  'pending',
  'synced',
  'failed',
]);
export const manualSlotTypeEnum = pgEnum('manual_slot_type', [
  'tidak_tersedia',
  'terisi_manual',
]);

export const users = pgTable(
  'users',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    name: text('name').notNull(),
    email: text('email').notNull().unique(),
    username: text('username'),
    passwordHash: text('password_hash').notNull(),
    whatsapp: text('whatsapp'),
    favoriteCapsterId: text('favorite_capster_id'),
    role: userRoleEnum('role').notNull().default('pelanggan'),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    check('users_email_lowercase_check', sql`${table.email} = lower(${table.email})`),
    uniqueIndex('users_username_unique').on(sql`lower(${table.username})`),
  ]
);

export const authLoginAttempts = pgTable('auth_login_attempts', {
  key: text('key').primaryKey(),
  failedAttempts: integer('failed_attempts').notNull().default(0),
  windowStartedAt: timestamp('window_started_at', { withTimezone: true })
    .notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true })
    .notNull()
    .defaultNow(),
});

export const serviceCategories = pgTable('service_categories', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  sortOrder: integer('sort_order').notNull().default(0),
  isActive: boolean('is_active').notNull().default(true),
});

export const services = pgTable(
  'services',
  {
    id: text('id').primaryKey(),
    categoryId: text('category_id')
      .notNull()
      .references(() => serviceCategories.id, { onDelete: 'restrict' }),
    name: text('name').notNull(),
    price: integer('price').notNull(),
    durationMinutes: integer('duration_minutes').notNull(),
    perUnit: boolean('per_unit').notNull().default(false),
    sortOrder: integer('sort_order').notNull().default(0),
    isActive: boolean('is_active').notNull().default(true),
  },
  (table) => [
    index('services_category_id_idx').on(table.categoryId),
    check('services_price_nonnegative_check', sql`${table.price} >= 0`),
    check(
      'services_duration_positive_check',
      sql`${table.durationMinutes} > 0`
    ),
  ]
);

export const capsters = pgTable(
  'capsters',
  {
    id: text('id').primaryKey(),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'set null' }),
    username: text('username').notNull().unique(),
    email: text('email').notNull().unique(),
    name: text('name').notNull(),
    title: text('title').notNull(),
    specialization: text('specialization').notNull().default(''),
    experience: text('experience').notNull().default(''),
    photoKey: text('photo_key'),
    isActive: boolean('is_active').notNull().default(true),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [uniqueIndex('capsters_user_id_unique_idx').on(table.userId)]
);

export const capsterProfiles = pgTable('capster_profiles', {
  capsterId: text('capster_id')
    .primaryKey()
    .references(() => capsters.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  title: text('title').notNull(),
  experience: text('experience').notNull(),
  whatsapp: text('whatsapp').notNull(),
  instagramCapster: text('instagram_capster').notNull(),
  instagramBarbershop: text('instagram_barbershop').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true })
    .notNull()
    .defaultNow(),
});

export const operationalConfig = pgTable(
  'operational_config',
  {
    id: integer('id').primaryKey().default(1),
    dailyWalkinQuota: integer('daily_walkin_quota').notNull().default(15),
    weekdayOpen: time('weekday_open').notNull(),
    weekdayClose: time('weekday_close').notNull(),
    weekendOpen: time('weekend_open').notNull(),
    weekendClose: time('weekend_close').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    check('operational_config_singleton_check', sql`${table.id} = 1`),
    check(
      'operational_config_quota_nonnegative_check',
      sql`${table.dailyWalkinQuota} >= 0`
    ),
  ]
);

export const queueSessions = pgTable(
  'queue_sessions',
  {
    operationalDay: date('operational_day', { mode: 'string' }).primaryKey(),
    maxQuota: integer('max_quota').notNull(),
    usedQuota: integer('used_quota').notNull().default(0),
    counter: integer('counter').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    check('queue_sessions_max_quota_check', sql`${table.maxQuota} >= 0`),
    check('queue_sessions_used_quota_check', sql`${table.usedQuota} >= 0`),
    check('queue_sessions_counter_check', sql`${table.counter} >= 0`),
  ]
);

export const walkinQueue = pgTable(
  'walkin_queue',
  {
    id: text('id').primaryKey(),
    queueNumber: text('queue_number').notNull(),
    serviceDate: date('service_date', { mode: 'string' }).notNull(),
    operationalDay: date('operational_day', { mode: 'string' }).notNull(),
    customerId: uuid('customer_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    customerName: text('customer_name'),
    publicName: text('public_name'),
    whatsapp: text('whatsapp'),
    capsterId: text('capster_id').references(() => capsters.id, {
      onDelete: 'set null',
    }),
    pickedAt: timestamp('picked_at', { withTimezone: true }).notNull(),
    status: queueStatusEnum('status').notNull().default('Waiting'),
    startedAt: timestamp('started_at', { withTimezone: true }),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
    actualDurationMinutes: integer('actual_duration_minutes'),
    serviceSummary: text('service_summary'),
    finalPrice: integer('final_price'),
    sheetSyncStatus: sheetSyncStatusEnum('sheet_sync_status'),
    sheetRowRef: text('sheet_row_ref'),
    sheetSyncError: text('sheet_sync_error'),
  },
  (table) => [
    index('walkin_queue_operational_day_status_idx').on(
      table.operationalDay,
      table.status
    ),
    index('walkin_queue_customer_id_idx').on(table.customerId),
    uniqueIndex('walkin_queue_active_customer_day_unique')
      .on(table.customerId, table.operationalDay)
      .where(
        sql`${table.customerId} IS NOT NULL AND ${table.status} IN ('Waiting', 'In-Service')`
      ),
    check(
      'walkin_queue_actual_duration_nonnegative_check',
      sql`${table.actualDurationMinutes} IS NULL OR ${table.actualDurationMinutes} >= 0`
    ),
    check(
      'walkin_queue_final_price_nonnegative_check',
      sql`${table.finalPrice} IS NULL OR ${table.finalPrice} >= 0`
    ),
  ]
);

export const capsterSchedules = pgTable(
  'capster_schedules',
  {
    capsterId: text('capster_id')
      .notNull()
      .references(() => capsters.id, { onDelete: 'cascade' }),
    scheduleDate: date('schedule_date', { mode: 'string' }).notNull(),
    workStart: time('work_start').notNull(),
    workEnd: time('work_end').notNull(),
    isDayOff: boolean('is_day_off').notNull().default(false),
    dayOffReason: text('day_off_reason'),
  },
  (table) => [
    primaryKey({ columns: [table.capsterId, table.scheduleDate] }),
    index('capster_schedules_date_idx').on(table.scheduleDate),
  ]
);

export const scheduleManualSlots = pgTable(
  'schedule_manual_slots',
  {
    capsterId: text('capster_id').notNull(),
    scheduleDate: date('schedule_date', { mode: 'string' }).notNull(),
    slotTime: time('slot_time').notNull(),
    type: manualSlotTypeEnum('type').notNull(),
    note: text('note'),
  },
  (table) => [
    primaryKey({
      columns: [table.capsterId, table.scheduleDate, table.slotTime],
    }),
    foreignKey({
      columns: [table.capsterId, table.scheduleDate],
      foreignColumns: [
        capsterSchedules.capsterId,
        capsterSchedules.scheduleDate,
      ],
      name: 'schedule_manual_slots_schedule_fk',
    }).onDelete('cascade'),
  ]
);

export const promotions = pgTable(
  'promotions',
  {
    id: text('id').primaryKey(),
    title: text('title').notNull(),
    description: text('description').notNull().default(''),
    discountMinPercent: integer('discount_min_percent').notNull(),
    discountMaxPercent: integer('discount_max_percent').notNull(),
    isActive: boolean('is_active').notNull().default(true),
    validFrom: date('valid_from', { mode: 'string' }),
    validUntil: date('valid_until', { mode: 'string' }),
    updatedBy: text('updated_by').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    check(
      'promotions_discount_range_check',
      sql`${table.discountMinPercent} >= 0 AND ${table.discountMaxPercent} >= ${table.discountMinPercent} AND ${table.discountMaxPercent} <= 100`
    ),
  ]
);

export const promotionServices = pgTable(
  'promotion_services',
  {
    promotionId: text('promotion_id')
      .notNull()
      .references(() => promotions.id, { onDelete: 'cascade' }),
    serviceId: text('service_id')
      .notNull()
      .references(() => services.id, { onDelete: 'restrict' }),
  },
  (table) => [
    primaryKey({ columns: [table.promotionId, table.serviceId] }),
    index('promotion_services_service_id_idx').on(table.serviceId),
  ]
);

export const bookings = pgTable(
  'bookings',
  {
    id: text('id').primaryKey(),
    ticketCode: text('ticket_code').notNull().unique(),
    customerId: uuid('customer_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    customerName: text('customer_name').notNull(),
    whatsapp: text('whatsapp').notNull(),
    capsterId: text('capster_id')
      .notNull()
      .references(() => capsters.id, { onDelete: 'restrict' }),
    bookingDate: date('booking_date', { mode: 'string' }).notNull(),
    startTime: time('start_time').notNull(),
    coveredSlots: time('covered_slots').array().notNull().default([]),
    status: bookingStatusEnum('status').notNull().default('Booked'),
    cancelReason: cancelReasonEnum('cancel_reason'),
    cancelNote: text('cancel_note'),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    startedAt: timestamp('started_at', { withTimezone: true }),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
    actualDurationMinutes: integer('actual_duration_minutes'),
    totalDurationMinutes: integer('total_duration_minutes'),
    subtotalPrice: integer('subtotal_price'),
    discountMin: integer('discount_min'),
    discountMax: integer('discount_max'),
    estimatedTotalMin: integer('estimated_total_min'),
    estimatedTotalMax: integer('estimated_total_max'),
    promoTitles: text('promo_titles').array().notNull().default([]),
    finalPrice: integer('final_price'),
    finalDiscountPercent: integer('final_discount_percent'),
    sheetSyncStatus: sheetSyncStatusEnum('sheet_sync_status'),
    sheetRowRef: text('sheet_row_ref'),
    sheetSyncError: text('sheet_sync_error'),
  },
  (table) => [
    index('bookings_capster_date_idx').on(table.capsterId, table.bookingDate),
    index('bookings_customer_id_idx').on(table.customerId),
    check(
      'bookings_discount_percent_check',
      sql`${table.finalDiscountPercent} IS NULL OR (${table.finalDiscountPercent} >= 0 AND ${table.finalDiscountPercent} <= 100)`
    ),
  ]
);

export const bookingServices = pgTable(
  'booking_services',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    bookingId: text('booking_id')
      .notNull()
      .references(() => bookings.id, { onDelete: 'cascade' }),
    serviceId: text('service_id').references(() => services.id, {
      onDelete: 'set null',
    }),
    serviceName: text('service_name').notNull(),
    categoryName: text('category_name').notNull(),
    unitPrice: integer('unit_price').notNull(),
    quantity: integer('quantity').notNull().default(1),
    durationMinutes: integer('duration_minutes').notNull(),
    discountMinPercent: integer('discount_min_percent').notNull().default(0),
    discountMaxPercent: integer('discount_max_percent').notNull().default(0),
  },
  (table) => [
    index('booking_services_booking_id_idx').on(table.bookingId),
    check('booking_services_unit_price_check', sql`${table.unitPrice} >= 0`),
    check('booking_services_quantity_check', sql`${table.quantity} > 0`),
    check(
      'booking_services_duration_check',
      sql`${table.durationMinutes} > 0`
    ),
  ]
);

export const bookingSlotLocks = pgTable(
  'booking_slot_locks',
  {
    capsterId: text('capster_id')
      .notNull()
      .references(() => capsters.id, { onDelete: 'cascade' }),
    bookingDate: date('booking_date', { mode: 'string' }).notNull(),
    slotTime: time('slot_time').notNull(),
    bookingId: text('booking_id')
      .notNull()
      .references(() => bookings.id, { onDelete: 'cascade' }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    primaryKey({
      columns: [table.capsterId, table.bookingDate, table.slotTime],
    }),
    index('booking_slot_locks_booking_id_idx').on(table.bookingId),
  ]
);

export const capsterSessions = pgTable('capster_sessions', {
  capsterId: text('capster_id')
    .primaryKey()
    .references(() => capsters.id, { onDelete: 'cascade' }),
  sessionId: text('session_id').notNull(),
  deviceInfo: text('device_info').notNull().default(''),
  loginAt: timestamp('login_at', { withTimezone: true }).notNull(),
  lastSeen: timestamp('last_seen', { withTimezone: true }).notNull(),
});
