import {
  ActionRowBuilder,
  ContainerBuilder,
  MessageFlags,
  SeparatorBuilder,
  SeparatorSpacingSize,
  StringSelectMenuBuilder,
  TextDisplayBuilder,
  escapeMarkdown,
} from 'discord.js';

export const FEATURE_LANGUAGES = Object.freeze(['en', 'th']);
export const FEATURES_SELECT_PUBLIC_ID = 'features:lang:public';
export const FEATURES_SELECT_EPHEMERAL_ID = 'features:lang:ephemeral';

const noMentions = () => ({ parse: [], repliedUser: false });
const text = (content) => new TextDisplayBuilder().setContent(content);
const divider = () => new SeparatorBuilder()
  .setDivider(true)
  .setSpacing(SeparatorSpacingSize.Small);
const safe = (value) => escapeMarkdown(String(value ?? ''), { maskedLink: true });

export function normalizeFeatureLang(lang) {
  return String(lang ?? '').trim().toLowerCase() === 'th' ? 'th' : 'en';
}

export const FEATURE_CATALOG = Object.freeze({
  en: Object.freeze({
    headingSuffix: '*Features:*',
    publicFooter: '-# 🌐 Select a language below to view privately (Ephemeral) · เลือกภาษาด้านล่างเพื่อดูเวอร์ชันภาษาไทยหรืออังกฤษแบบส่วนตัว',
    ephemeralFooter: '-# 🔒 Only visible to you · Switch language anytime using the menu below.',
    sections: Object.freeze([
      Object.freeze({
        title: '👁️ **VISUALS**',
        items: Object.freeze([
          'Enable ESP',
          'Other Players ESP',
          'NPC ESP',
          'Collectables ESP',
          'Dropped Items ESP',
          'Fruit Trees ESP',
          'Show Names & Distance',
          'Show Item Icons',
          'Custom ESP Colors',
          'Live ESP Preview',
        ]),
      }),
      Object.freeze({
        title: '🌸 **AUTO COLLECTION**',
        items: Object.freeze([
          'Auto Collect Items',
          'Area Pickup & Safe Mode',
          'Auto Pick Flowers & Crops',
          'Auto Pick Materials & Drops',
          'Auto Shake Fruit Trees',
          'Auto Chop Wood (Map Loop)',
          'Auto Mine Rocks (Map Loop)',
          'Auto Pick Fruit (Map Loop)',
          'Auto Catch Beach Crabs',
          'Auto Catch Insects',
          'Auto Switch Tools',
          'Auto Eat Food (Low Energy)',
          'Auto Close New Catch Popup',
        ]),
      }),
      Object.freeze({
        title: '🎣 **FISHING**',
        items: Object.freeze([
          'Map-Wide Auto Fish',
          'Pond / River / Sea Filters',
          'Auto Bite & Reel',
          'Smart Rod Pull & Tension',
          'Auto Re-cast',
          'One-Key Calibration (F8)',
          'Catches Counter',
        ]),
      }),
      Object.freeze({
        title: '🌱 **AUTO FARMING**',
        items: Object.freeze([
          'Auto Farm Suite',
          'Auto Water Crops',
          'Auto Water Flowers',
          'Auto Plant Seeds',
          'Auto Harvest Crops',
          'Crop & Seed Selector',
          'Auto Collect Fertilizer',
          'My Planet Only Protection',
        ]),
      }),
      Object.freeze({
        title: '🍳 **RECIPES & COOKING**',
        items: Object.freeze([
          'Full Recipe Browser (TH / EN)',
          'Live Bag Ingredient Check',
          'Craftable-Only Filter',
          'Instant Cook & Cook Max',
          'Auto Cutscene Skip',
        ]),
      }),
      Object.freeze({
        title: '🛒 **SHOP & REDEEM**',
        items: Object.freeze([
          "Glenn's Goods Live Store Browser",
          'Auto-Buy Items & Return Home',
          'Live Best Crop Sell Prices',
          'Warp to Sell',
          'Redeem All Working Codes',
          'Auto Claim Mail Rewards',
        ]),
      }),
      Object.freeze({
        title: '📍 **TELEPORT & MOVEMENT**',
        items: Object.freeze([
          'Teleport to Coordinates',
          'Saved Waypoints',
          'Warp to Nearest Fish / Plant / Tree / Drop / NPC',
          'Live Entity Browser (Search, TP & Pick)',
          'Fly & Noclip',
          'Walk / Run Speed Multiplier',
          'Fast Tool Action',
          'Camera Zoom (FOV)',
        ]),
      }),
      Object.freeze({
        title: '💬 **STORY & SKIP**',
        items: Object.freeze([
          'Auto Skip Dialogue',
          'Instant Text',
          'Auto Select Dialogue Choice',
          'Auto Skip Cutscenes',
          'Unlock All Skip Buttons',
          'Skip Fullscreen Videos',
        ]),
      }),
      Object.freeze({
        title: '👗 **APPEARANCE & SKINS**',
        items: Object.freeze([
          'Local Outfit Changer (Full Catalog & Preview)',
          'Random Full Set & Wear by ID',
          'Local Tool Skins Changer (Rod, Axe, Net, Shovel)',
          'Unlock Native Tool Skin UI',
          'Keep Outfits & Skins Across Maps',
        ]),
      }),
      Object.freeze({
        title: '⚡ **WORLD & FPS BOOST**',
        items: Object.freeze([
          'Freeze Time of Day',
          'Custom Weather Override',
          'FPS Unlocker & Disable VSync',
          'One-Click FPS Boost Modes',
          'Render Scale & RAM Cleaner',
          'Disable Shadows, Fog, Clouds & Grass',
        ]),
      }),
      Object.freeze({
        title: '🛡️ **SAFETY & UI**',
        items: Object.freeze([
          'Player Safety Guard (Auto-Stop When Player Joins)',
          'One-Click Stop All Auto',
          'Play & Click In-Game While Menu Is Open',
          'Custom Hotkeys & Auto-Saved Configs',
        ]),
      }),
    ]),
  }),
  th: Object.freeze({
    headingSuffix: 'ฟีเจอร์ทั้งหมด (Features)',
    publicFooter: '-# 🌐 Select a language below to view privately (Ephemeral) · เลือกภาษาด้านล่างเพื่อดูเวอร์ชันภาษาไทยหรืออังกฤษแบบส่วนตัว',
    ephemeralFooter: '-# 🔒 เห็นเฉพาะคุณเท่านั้น · สลับภาษาได้ตลอดเวลาจากเมนูด้านล่าง',
    sections: Object.freeze([
      Object.freeze({
        title: '👁️ **การมองเห็น (VISUALS)**',
        items: Object.freeze([
          'เปิดใช้งาน ESP',
          'ESP ผู้เล่นอื่น',
          'ESP NPC',
          'ESP ของสะสม (Collectables)',
          'ESP ไอเทมตกพื้น',
          'ESP ต้นผลไม้',
          'แสดงชื่อและระยะห่าง',
          'แสดงไอคอนไอเทม',
          'ปรับแต่งสี ESP ได้เอง',
          'พรีวิว ESP แบบเรียลไทม์',
        ]),
      }),
      Object.freeze({
        title: '🌸 **เก็บของอัตโนมัติ (AUTO COLLECTION)**',
        items: Object.freeze([
          'เก็บไอเทมอัตโนมัติ',
          'เก็บของรอบตัว & โหมดปลอดภัย',
          'เก็บดอกไม้ & พืชผลอัตโนมัติ',
          'เก็บวัตถุดิบ & ของดรอปอัตโนมัติ',
          'เขย่าต้นผลไม้อัตโนมัติ',
          'ตัดไม้อัตโนมัติ (วนทั่วแมพ)',
          'ขุดหินอัตโนมัติ (วนทั่วแมพ)',
          'เก็บผลไม้อัตโนมัติ (วนทั่วแมพ)',
          'จับปูชายหาดอัตโนมัติ',
          'จับแมลงอัตโนมัติ',
          'สลับอุปกรณ์อัตโนมัติ',
          'กินอาหารอัตโนมัติเมื่อพลังงานต่ำ',
          'ปิดหน้าต่างแจ้งเตือนจับใหม่ให้อัตโนมัติ',
        ]),
      }),
      Object.freeze({
        title: '🎣 **ตกปลาอัตโนมัติ (FISHING)**',
        items: Object.freeze([
          'ตกปลาอัตโนมัติทั่วทั้งแมพ',
          'ตัวกรองบ่อ / แม่น้ำ / ทะเล',
          'วัดเบ็ด & ดึงปลาอัตโนมัติ',
          'ดึงคันเบ็ดและคุมแรงตึงอัจฉริยะ',
          'เหวี่ยงเบ็ดซ้ำอัตโนมัติ',
          'คาลิเบรตปุ่มเดียว (F8)',
          'ตัวนับจำนวนปลาที่จับได้',
        ]),
      }),
      Object.freeze({
        title: '🌱 **ทำฟาร์มอัตโนมัติ (AUTO FARMING)**',
        items: Object.freeze([
          'ชุดระบบทำฟาร์มอัตโนมัติครบวงจร',
          'รดน้ำพืชผลอัตโนมัติ',
          'รดน้ำดอกไม้อัตโนมัติ',
          'ปลูกเมล็ดอัตโนมัติ',
          'เก็บเกี่ยวผลผลิตอัตโนมัติ',
          'ตัวเลือกพืชผล & เมล็ดพันธุ์',
          'เก็บปุ๋ยอัตโนมัติ',
          'ป้องกันทำงานเฉพาะดาวของตัวเอง',
        ]),
      }),
      Object.freeze({
        title: '🍳 **สูตรอาหาร & ทำอาหาร (RECIPES & COOKING)**',
        items: Object.freeze([
          'ค้นหาสูตรอาหารครบทุกเมนู (TH / EN)',
          'เช็กวัตถุดิบในกระเป๋าแบบเรียลไทม์',
          'กรองเฉพาะเมนูที่ทำได้',
          'ทำอาหารทันที & ทำสูงสุด (Cook Max)',
          'ข้ามคัตซีนทำอาหารอัตโนมัติ',
        ]),
      }),
      Object.freeze({
        title: '🛒 **ร้านค้า & แลกโค้ด (SHOP & REDEEM)**',
        items: Object.freeze([
          "ดูสินค้าร้าน Glenn's Goods แบบสด",
          'ซื้อของอัตโนมัติ & วาร์ปกลับบ้าน',
          'เช็กราคาขายพืชผลดีที่สุดแบบเรียลไทม์',
          'วาร์ปไปจุดขายของ',
          'กรอกโค้ดที่ใช้งานได้ทั้งหมดอัตโนมัติ',
          'รับของรางวัลจากจดหมายอัตโนมัติ',
        ]),
      }),
      Object.freeze({
        title: '📍 **วาร์ป & การเคลื่อนที่ (TELEPORT & MOVEMENT)**',
        items: Object.freeze([
          'วาร์ปไปยังพิกัดที่กำหนด',
          'บันทึกจุดวาร์ป (Waypoints)',
          'วาร์ปไปหาปลา / พืช / ต้นไม้ / ของดรอป / NPC ที่ใกล้ที่สุด',
          'ค้นหาเอนทิตี้แบบเรียลไทม์ (ค้นหา, วาร์ป & เก็บ)',
          'บิน & เดินทะลุสิ่งกีดขวาง (Fly & Noclip)',
          'ปรับตัวคูณความเร็วเดิน / วิ่ง',
          'ใช้อุปกรณ์ไวขึ้น (Fast Tool Action)',
          'ซูมกล้อง & ปรับระยะมอง (FOV)',
        ]),
      }),
      Object.freeze({
        title: '💬 **เนื้อเรื่อง & ข้ามฉาก (STORY & SKIP)**',
        items: Object.freeze([
          'ข้ามบทสนทนาอัตโนมัติ',
          'ข้อความขึ้นทันที (Instant Text)',
          'เลือกตัวเลือกบทสนทนาอัตโนมัติ',
          'ข้ามคัตซีนอัตโนมัติ',
          'ปลดล็อกปุ่มข้ามทั้งหมด',
          'ข้ามวิดีโอเต็มจอ',
        ]),
      }),
      Object.freeze({
        title: '👗 **ชุดแฟชั่น & สกิน (APPEARANCE & SKINS)**',
        items: Object.freeze([
          'เปลี่ยนชุดฝั่งเครื่อง (ครบแคตตาล็อก + พรีวิว)',
          'สุ่มชุดเต็มเซ็ต & ใส่ชุดตาม ID',
          'เปลี่ยนสกินอุปกรณ์ฝั่งเครื่อง (เบ็ด, ขวาน, สวิง, พลั่ว)',
          'ปลดล็อกหน้า UI เปลี่ยนสกินอุปกรณ์ของเกม',
          'คงชุดและสกินไว้แม้ย้ายแมพ',
        ]),
      }),
      Object.freeze({
        title: '⚡ **โลก & เพิ่มเฟรมเรต (WORLD & FPS BOOST)**',
        items: Object.freeze([
          'หยุดเวลาของวัน (Freeze Time)',
          'ปรับสภาพอากาศได้ตามใจ',
          'ปลดล็อก FPS & ปิด VSync',
          'โหมดเพิ่ม FPS ในคลิกเดียว',
          'ปรับ Render Scale & ล้าง RAM',
          'ปิดเงา, หมอก, ก้อนเมฆ & หญ้า',
        ]),
      }),
      Object.freeze({
        title: '🛡️ **ความปลอดภัย & เมนู (SAFETY & UI)**',
        items: Object.freeze([
          'ระบบเฝ้าระวังผู้เล่น (หยุดออโต้ทันทีเมื่อมีคนเข้าห้อง)',
          'หยุดระบบออโต้ทั้งหมดในคลิกเดียว',
          'เล่นและคลิกในเกมได้แม้เปิดเมนูค้างไว้',
          'ตั้งปุ่มลัดเองได้ & บันทึกการตั้งค่าอัตโนมัติ',
        ]),
      }),
    ]),
  }),
});

const SECTION_GROUPS = Object.freeze([
  [0, 1],
  [2, 3, 4, 5],
  [6, 7, 8],
  [9, 10],
]);

function formatSection(section) {
  return `${section.title}\n${section.items.map((item) => `• ${item}`).join('\n')}`;
}

export function featuresPanel({
  lang = 'en',
  config = {},
  ephemeral = false,
  mode = ephemeral ? 'ephemeral' : 'public',
} = {}) {
  const normalized = normalizeFeatureLang(lang);
  const catalog = FEATURE_CATALOG[normalized];
  const shopName = safe(config.shopName || 'Luminos');
  const isEphemeralMode = mode === 'ephemeral';
  const selectId = isEphemeralMode ? FEATURES_SELECT_EPHEMERAL_ID : FEATURES_SELECT_PUBLIC_ID;
  const footerText = isEphemeralMode ? catalog.ephemeralFooter : catalog.publicFooter;

  const container = new ContainerBuilder()
    .addTextDisplayComponents(text(`## ${shopName} — ${catalog.headingSuffix}`));

  for (const indices of SECTION_GROUPS) {
    const groupText = indices.map((idx) => formatSection(catalog.sections[idx])).join('\n\n');
    container
      .addSeparatorComponents(divider())
      .addTextDisplayComponents(text(groupText));
  }

  const select = new StringSelectMenuBuilder()
    .setCustomId(selectId)
    .setPlaceholder('🌐 Select Language / เลือกภาษา')
    .setMinValues(1)
    .setMaxValues(1)
    .addOptions(
      {
        label: 'English',
        value: 'en',
        description: 'View full feature list in English',
        emoji: '🇬🇧',
        ...(isEphemeralMode ? { default: normalized === 'en' } : {}),
      },
      {
        label: 'ภาษาไทย',
        value: 'th',
        description: 'ดูรายการฟังก์ชันทั้งหมดเป็นภาษาไทย',
        emoji: '🇹🇭',
        ...(isEphemeralMode ? { default: normalized === 'th' } : {}),
      },
    );

  container
    .addSeparatorComponents(divider())
    .addTextDisplayComponents(text(footerText))
    .addActionRowComponents(new ActionRowBuilder().addComponents(select));

  return {
    components: [container],
    flags: MessageFlags.IsComponentsV2 | (ephemeral ? MessageFlags.Ephemeral : 0),
    allowedMentions: noMentions(),
  };
}

export function featuresUpdatePayload({ lang = 'en', config = {} } = {}) {
  return featuresPanel({
    lang,
    config,
    ephemeral: false,
    mode: 'ephemeral',
  });
}
