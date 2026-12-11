import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ContainerBuilder,
  LabelBuilder,
  MediaGalleryBuilder,
  MediaGalleryItemBuilder,
  MessageFlags,
  ModalBuilder,
  SeparatorBuilder,
  SeparatorSpacingSize,
  StringSelectMenuBuilder,
  TextDisplayBuilder,
  TextInputBuilder,
  TextInputStyle,
  escapeMarkdown,
} from 'discord.js';
import { icon, componentEmoji } from './emojis.js';
import { getPaymentMethods } from './payments.js';
import { getPurchasePlans, planRevision } from './purchase.js';

const noMentions = () => ({ parse: [], repliedUser: false });
const text = (content) => new TextDisplayBuilder().setContent(content);
const divider = () => new SeparatorBuilder()
  .setDivider(true)
  .setSpacing(SeparatorSpacingSize.Small);
const safe = (value) => escapeMarkdown(String(value ?? ''), { maskedLink: true });
const titled = (config, key, heading) => `${icon(config, key)} ${heading}`.trim();

function message(container, ephemeral = false) {
  return {
    components: [container],
    flags: MessageFlags.IsComponentsV2 | (ephemeral ? MessageFlags.Ephemeral : 0),
    allowedMentions: noMentions(),
  };
}

function button(id, label, style, config, emojiKey) {
  const result = new ButtonBuilder().setCustomId(id).setLabel(label).setStyle(style);
  const emoji = componentEmoji(config, emojiKey);
  if (emoji) result.setEmoji(emoji);
  return result;
}

function money(satang) {
  if (!Number.isSafeInteger(satang) || satang <= 0) {
    return 'รอแจ้งยอด / Awaiting total';
  }
  return `${(satang / 100).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })} THB`;
}

function itemText(ticket) {
  if (ticket.kind !== 'order') return 'สอบถาม / แจ้งปัญหา · Support / Report';
  return `**สินค้า / Product:** ${safe(ticket.product)}`
    + (ticket.quantity > 1 ? ` × ${safe(ticket.quantity)}` : '')
    + (ticket.license_label ? `\n**ระยะเวลา / License:** ${safe(ticket.license_label)}` : '');
}

export function v2Notice(content, { ephemeral = false } = {}) {
  return message(new ContainerBuilder()
    .addTextDisplayComponents(text(content)), ephemeral);
}

function planPriceList(config, store) {
  return getPurchasePlans(config, store)
    .filter(plan => Number.isSafeInteger(plan.price_satang) && plan.price_satang > 0)
    .map(plan => `**${safe(plan.label)}** · ${money(plan.price_satang)}`).join('\n');
}

export function orderPanel(config, store) {
  const prices = planPriceList(config, store);
  const container = new ContainerBuilder()
    .addTextDisplayComponents(text(
      `## ${titled(config, 'order', safe(config.shopName))}\nสั่งซื้อ / สอบถาม · Orders & Support`,
    ))
    .addSeparatorComponents(divider())
    .addTextDisplayComponents(text(
      (prices ? `${prices}\n\n` : '')
      + 'กดเพื่อเปิดห้องส่วนตัว / Choose an option to open a private ticket.',
    ))
    .addActionRowComponents(new ActionRowBuilder().addComponents(
      button('shop:order', 'Buy Product', ButtonStyle.Success, config, 'order'),
      button('shop:support', 'Support / Report', ButtonStyle.Secondary, config, 'support'),
    ));
  return message(container);
}

export function purchasePriceChangedPanel(session, config, store) {
  return message(new ContainerBuilder()
    .addTextDisplayComponents(text('## ราคาอัปเดตแล้ว / Prices Updated\nแพ็กเกจหรือราคาเปลี่ยนไป กรุณาโหลดราคาล่าสุดก่อนยืนยันซื้อ / The plan or price has changed. Refresh prices before ordering.'))
    .addTextDisplayComponents(text(planPriceList(config, store) || 'ให้แอดมินตั้งราคาด้วย /setprice / Ask staff to configure prices.'))
    .addActionRowComponents(new ActionRowBuilder().addComponents(
      button(`purchase:refresh:${session.id}:${session.method_id}`, 'Refresh Prices', ButtonStyle.Primary, config, 'order'),
    )), true);
}

export function purchaseMethodsPanel(session, config) {
  const methods = getPaymentMethods(config);
  const product = session.product || config.purchaseProductName || config.shopName;
  const container = new ContainerBuilder()
    .addTextDisplayComponents(text(
      `## ${titled(config, 'payment', 'Payment Method')}\nเลือกช่องทางชำระ · **${safe(product)}**`,
    ))
    .addSeparatorComponents(divider())
    .addTextDisplayComponents(text(methods.length
      ? 'เลือกวิธีจ่าย แล้วเลือกระยะเวลา / Choose payment, then duration.'
      : 'ติดต่อแอดมิน / Contact staff to set up payment.'));
  for (let start = 0; start < methods.length; start += 5) {
    container.addActionRowComponents(new ActionRowBuilder().addComponents(
      methods.slice(start, start + 5).map((method) => button(
        `purchase:method:${session.id}:${method.id}`,
        method.label, ButtonStyle.Primary, config, method.emojiKey || 'payment',
      )),
    ));
  }
  container.addActionRowComponents(new ActionRowBuilder().addComponents(
    button(`purchase:methods:${session.id}`, 'Refresh Methods', ButtonStyle.Secondary, config, 'payment'),
  ));
  return message(container, true);
}

export function purchaseDurationModal(session, method, config) {
  const product = session.product || config.purchaseProductName || config.shopName || 'License';
  const title = /^[\x20-\x7E]+$/.test(product) ? `Purchase ${product}`.slice(0, 45) : 'Purchase License';
  const select = new StringSelectMenuBuilder()
    .setCustomId('duration')
    .setPlaceholder('Choose a license duration')
    .setRequired(true)
    .setMinValues(1)
    .setMaxValues(1)
    .addOptions(getPurchasePlans(config).map((plan) => {
      const price = Number.isSafeInteger(plan.price_satang) && plan.price_satang > 0
        ? `${(plan.price_satang / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} THB`
        : 'Staff will confirm the price';
      return {
        label: plan.label,
        value: plan.id,
        description: `${price}${plan.description ? ` - ${plan.description}` : ''}`.slice(0, 100),
      };
    }));
  return new ModalBuilder()
    .setCustomId(`purchase:duration:${session.id}:${method.id}:${planRevision(session.plans_json)}`)
    .setTitle(title)
    .addLabelComponents(new LabelBuilder()
      .setLabel('Which license would you like?')
      .setDescription(`Payment: ${method.label}`.slice(0, 100))
      .setStringSelectMenuComponent(select));
}

export function ticketPanel(ticket, config, qrFilename,
  method = getPaymentMethods(config).find((item) => item.id === ticket.payment_method) || null) {
  const paid = ticket.status === 'paid' || Boolean(ticket.paid_at);
  const order = ticket.kind === 'order';
  const methods = getPaymentMethods(config);
  const container = new ContainerBuilder()
    .addTextDisplayComponents(text(
      `## ${titled(config, paid ? 'paid' : order ? 'order' : 'support',
        paid ? 'Payment Received' : order ? 'Your Order' : 'Support Ticket')}\n`
      + `<@${ticket.user_id}> · **${safe(config.shopName)}**`,
    ))
    .addTextDisplayComponents(text(
      order ? `${itemText(ticket)}\n**ยอด / Total:** ${money(ticket.amount_satang)}`
        : 'แจ้งรายละเอียดในห้องนี้ / Tell us how we can help.',
    ));

  if (order && !paid) {
    if (method) {
      container.addSeparatorComponents(divider())
        .addTextDisplayComponents(text(
          `**${titled(config, method.emojiKey || 'payment', safe(method.label))}**`
          + (method.id === 'paypal' ? '' : `\n${safe(method.details)}`),
        ));
      if (method.type === 'promptpay' && qrFilename && Number.isSafeInteger(ticket.amount_satang) && ticket.amount_satang > 0) {
        container.addMediaGalleryComponents(new MediaGalleryBuilder().addItems(
          new MediaGalleryItemBuilder()
            .setURL(`attachment://${qrFilename}`)
            .setDescription(`PromptPay QR · ${money(ticket.amount_satang)}`),
        ));
      }
      if (method.url) {
        const link = new ButtonBuilder()
          .setLabel('Open Payment Page')
          .setStyle(ButtonStyle.Link)
          .setURL(method.url);
        const emoji = componentEmoji(config, 'link');
        if (emoji) link.setEmoji(emoji);
        container.addActionRowComponents(new ActionRowBuilder().addComponents(link));
      }
    }
    if (methods.length) {
      const select = new StringSelectMenuBuilder()
        .setCustomId(`payment:choose:${ticket.id}`)
        .setPlaceholder('Choose a payment method')
        .setMinValues(1)
        .setMaxValues(1)
        .addOptions(methods.map((item) => {
          const option = {
            label: item.label,
            description: item.description,
            value: item.id,
            default: item.id === method?.id,
          };
          const emoji = componentEmoji(config, item.emojiKey || 'payment');
          if (emoji) option.emoji = emoji;
          return option;
        }));
      container.addActionRowComponents(new ActionRowBuilder().addComponents(select));
    }
    container.addTextDisplayComponents(text(
      !methods.length ? 'ติดต่อแอดมินเรื่องชำระเงิน / Contact staff for payment.'
        : Number.isSafeInteger(ticket.amount_satang) && ticket.amount_satang > 0
          ? 'โอนแล้วแนบสลิปในห้องนี้ / Pay, then attach your receipt here.'
          : 'รอแอดมินแจ้งยอดก่อนโอน / Wait for staff to confirm the total.',
    ));
  } else if (paid) {
    container.addTextDisplayComponents(text('รับเงินแล้ว รอรับสินค้า / Paid. Awaiting delivery.'));
  }
  container.addSeparatorComponents(divider())
    .addTextDisplayComponents(text('-# สำหรับแอดมินเท่านั้น / Staff only'))
    .addActionRowComponents(new ActionRowBuilder().addComponents(
      button('ticket:paid', 'Mark as Paid', ButtonStyle.Success, config, 'paid'),
      button('ticket:close', 'Save & Close', ButtonStyle.Danger, config, 'close'),
    ));
  return message(container);
}

export function paymentPanel(ticket, config, qrFilename, method) {
  return ticketPanel(ticket, config, qrFilename, method);
}

export function closedDm(ticket, config) {
  const canReview = ticket.kind === 'order' && Boolean(ticket.paid_at);
  const container = new ContainerBuilder()
    .addTextDisplayComponents(text(
      `## ${titled(config, 'paid', 'Ticket Closed')}\nปิดดีลแล้ว · **${safe(config.shopName)}**`,
    ))
    .addSeparatorComponents(divider())
    .addTextDisplayComponents(text(
      `${itemText(ticket)}\n\n`
      + 'เก็บไฟล์แชทไว้เป็นหลักฐาน / Keep your chat archive for reference.'
      + (canReview
        ? '\nให้คะแนนร้านด้านล่าง / Rate our store below.'
        : ''),
    ));
  if (canReview) container.addActionRowComponents(new ActionRowBuilder().addComponents(
    button(`review:open:${ticket.id}`, 'Rate Our Store', ButtonStyle.Primary, config, 'star'),
  ));
  return message(container);
}

export function ratingPicker(ticket, config = {}) {
  return message(new ContainerBuilder()
    .addTextDisplayComponents(text(
      `## ${titled(config, 'star', 'Rate Our Store')}\nให้คะแนนได้ครั้งเดียว / One rating per order.\n`
      + '-# รีวิวจะแสดงในห้องเครดิต / Published in store reviews.',
    ))
    .addActionRowComponents(new ActionRowBuilder().addComponents(
      new StringSelectMenuBuilder()
        .setCustomId(`review:stars:${ticket.id}`)
        .setPlaceholder('Select a rating (1-5 stars)')
        .setMinValues(1)
        .setMaxValues(1)
        .addOptions([1, 2, 3, 4, 5].map((rating) => {
          const option = {
            label: `${rating} ${rating === 1 ? 'Star' : 'Stars'}`,
            value: String(rating),
            description: ['Needs improvement', 'Fair', 'Good', 'Very good', 'Excellent'][rating - 1],
          };
          const emoji = componentEmoji(config, 'star');
          if (emoji) option.emoji = emoji;
          return option;
        })),
    )));
}

export function reviewPanel(ticket, rating, config) {
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
    throw new RangeError('คะแนนต้องเป็นจำนวนเต็มระหว่าง 1–5 / Rating must be an integer from 1 to 5');
  }
  if (ticket.kind !== 'order' || !ticket.paid_at) {
    throw new Error('ให้คะแนนได้เฉพาะคำสั่งซื้อที่แอดมินยืนยันรับยอดแล้ว / Only confirmed paid orders can be reviewed');
  }
  return message(new ContainerBuilder()
    .addTextDisplayComponents(text(
      `## ${titled(config, 'star', `Review · ${rating}/5`)}\nรีวิวจากลูกค้า · **${safe(config.shopName)}**`,
    ))
    .addSeparatorComponents(divider())
    .addTextDisplayComponents(text(
      `<@${ticket.user_id}>\n${itemText(ticket)}`,
    ))
    .addTextDisplayComponents(text(
      '-# ลูกค้าที่ซื้อจริง / Verified purchase',
    )));
}

export function orderModal() {
  return new ModalBuilder()
    .setCustomId('shop:order-modal')
    .setTitle('Buy Product')
    .addLabelComponents(
      new LabelBuilder()
        .setLabel('Product')
        .setDescription('Enter the product name you want to order.')
        .setTextInputComponent(new TextInputBuilder()
          .setCustomId('product')
          .setStyle(TextInputStyle.Short)
          .setPlaceholder('For example: Product A')
          .setMinLength(1)
          .setMaxLength(200)
          .setRequired(true)),
      new LabelBuilder()
        .setLabel('Quantity')
        .setTextInputComponent(new TextInputBuilder()
          .setCustomId('quantity')
          .setStyle(TextInputStyle.Short)
          .setPlaceholder('For example: 1')
          .setMinLength(1)
          .setMaxLength(7)
          .setRequired(true)),
    );
}

export function paymentModal(ticket) {
  const input = new TextInputBuilder()
    .setCustomId('amount')
    .setStyle(TextInputStyle.Short)
    .setPlaceholder('For example: 199 or 199.50')
    .setMinLength(1)
    .setMaxLength(12)
    .setRequired(true);
  if (Number.isSafeInteger(ticket.amount_satang) && ticket.amount_satang > 0) {
    input.setValue((ticket.amount_satang / 100).toFixed(2));
  }
  return new ModalBuilder()
    .setCustomId('ticket:payment-modal')
    .setTitle('Payment Details')
    .addLabelComponents(new LabelBuilder()
      .setLabel('Total Amount (THB)')
      .setDescription('Enter the final order total, including all items.')
      .setTextInputComponent(input));
}
