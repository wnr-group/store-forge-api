import {
  asset,
  button,
  heading,
  node,
  page,
  text,
  type Child,
  type PageDocument,
} from './dsl.js';

/**
 * Designed About and Contact pages for the themes that do not have a hand-built pair (Atelier, Voltage, Lumière, Haven, Freshly and
 * Plain). They are stored in the theme document (`settings.pages.about` and `settings.pages.contact`) and shown at /about and /contact,
 * which every theme's header and footer already link to.
 *
 * One builder lays the sections out the same way for every theme, so editing feels the same everywhere; each theme then brings its own
 * hero style, pictures, colours and wording, so the pages look like the rest of that theme and not like a recoloured copy.
 *
 * Every word, number and address here is a placeholder the merchant replaces in the editor. There is no contact form because the
 * platform has no way to receive one yet; email is the way in.
 */

/** Replace with the store's own address. */
const EMAIL = 'mailto:hello@example.com';

export interface PageStyle {
  /** The theme's own folder of pictures (`/themes/<theme>/`). */
  theme: string;
  /** The picture for the top of a page and the sections beside text. Null for a theme that has no pictures: text sections stand in. */
  image: string | null;
  /** A second picture for variety; falls back to `image`. */
  image2?: string | null;
  /** What each picture shows, for people who cannot see it. Every picture carries it (the publish checks require it). */
  imageAlt: string;
  image2Alt?: string;
  hero: {
    variant: 'banner' | 'split' | 'spotlight' | 'classic';
    alignment: 'left' | 'center';
    height: 'small' | 'medium' | 'large';
    /** Dark text for light pictures (the picture needs no overlay). */
    textTone?: 'light' | 'dark';
    overlay?: number;
    accentColor: string;
  };
  /** Image-with-text look (drawn by themes whose look supports it). */
  panel: 'plain' | 'panel';
  /** The closing banner sets both its colours (the publish checks need a text and a background colour together). */
  deep: string;
  deepText: string;
}

export interface AboutCopy {
  hero: {
    eyebrow?: string;
    heading: string;
    subheading: string;
    cta: [string, string];
    more: [string, string];
  };
  figures: [string, string][];
  story: {
    eyebrow: string;
    heading: string;
    first: string;
    second: string;
    cta: [string, string];
  };
  values: { eyebrow: string; heading: string; items: [string, string][] };
  process: {
    eyebrow: string;
    heading: string;
    body: string;
    cta: [string, string];
  };
  invite: { title: string; text: string };
}

export interface ContactCopy {
  intro: { heading: string; body: string; mail: string; browse: string };
  details: {
    visit: [string, string];
    write: [string, string];
    call: [string, string];
  };
  visit: {
    eyebrow: string;
    heading: string;
    body: string;
    hours: string;
    cta: string;
  };
  questions: { subheading: string; items: [string, string][] };
  closing: { title: string; text: string };
}

const column = (id: string, title: string, body: string): Child => [
  id,
  node('column', { title, text: body }),
];

const faq = (id: string, question: string, answer: string): Child => [
  id,
  node('collapsible-item', { heading: question, content: answer }),
];

/**
 * The title above a row of columns. The default look draws no heading of its own on a multi-column section (only the boutique look
 * does), so the title is a small text band, which reads the same in every look. Sections keep the theme's own background: setting a
 * background colour without a text colour makes the publish checks ask for a manual contrast review.
 */
const titleBand = (title: string): ReturnType<typeof node> =>
  node('rich-text', { alignment: 'center', maxWidth: 'normal' }, [
    ['h', heading(title, 'h2', 'center')],
  ]);

/** The picture beside a section, with its description, or none for a theme without pictures. */
const picture = (s: PageStyle, second = false) => {
  const file = second ? (s.image2 ?? s.image) : s.image;
  if (!file) return null;
  const alt = second ? (s.image2Alt ?? s.imageAlt) : s.imageAlt;
  return { ...asset(s.theme, file), alt };
};

/**
 * A heading with text and buttons, set beside a picture. A theme without pictures gets the same words as a centred text section, so
 * every theme's page reads the same way and the merchant can add a picture later.
 */
const beside = (
  s: PageStyle,
  opts: {
    eyebrow: string;
    variant: PageStyle['panel'];
    side: 'left' | 'right';
    second?: boolean;
    h1?: boolean;
  },
  blocks: Child[],
) => {
  const image = picture(s, opts.second);
  if (!image)
    return node(
      'rich-text',
      { alignment: 'center', maxWidth: 'normal' },
      blocks,
    );
  return node(
    'image-with-text',
    {
      variant: opts.variant,
      eyebrow: opts.eyebrow,
      image,
      imagePosition: opts.side,
      imageWidth: 'medium',
    },
    blocks,
  );
};

/** The top of a page: the theme's own style of hero, or a centred intro for a theme without pictures. */
const top = (
  s: PageStyle,
  h: { eyebrow?: string; heading: string; subheading: string },
  buttons: Child[],
) => {
  const image = picture(s);
  if (!image)
    return node('rich-text', { alignment: 'center', maxWidth: 'normal' }, [
      ['h', heading(h.heading, 'h1', 'center')],
      ['t', text(h.subheading, 'center')],
      ...buttons,
    ]);
  return node(
    'hero',
    {
      variant: s.hero.variant,
      alignment: s.hero.alignment,
      height: s.hero.height,
      ...(s.hero.textTone ? { textTone: s.hero.textTone } : {}),
      ...(s.hero.overlay !== undefined ? { overlay: s.hero.overlay } : {}),
      ...(h.eyebrow ? { eyebrow: h.eyebrow } : {}),
      heading: h.heading,
      subheading: h.subheading,
      accentColor: s.hero.accentColor,
      image,
    },
    buttons,
  );
};

export const aboutPage = (s: PageStyle, c: AboutCopy): PageDocument =>
  page('classic', [
    [
      'hero',
      top(s, c.hero, [
        ['shop', button(c.hero.cta[0], c.hero.cta[1])],
        ['talk', button(c.hero.more[0], c.hero.more[1], 'outline')],
      ]),
    ],
    [
      'figures',
      node(
        'multicolumn',
        { columns: 4, columnAlignment: 'left' },
        c.figures.map(([figure, label], i) =>
          column(`f${i + 1}`, figure, label),
        ),
      ),
    ],
    [
      'story',
      beside(s, { eyebrow: c.story.eyebrow, variant: 'plain', side: 'left' }, [
        ['h', heading(c.story.heading)],
        ['p1', text(c.story.first)],
        ['p2', text(c.story.second)],
        ['cta', button(c.story.cta[0], c.story.cta[1])],
      ]),
    ],
    ['valuesTitle', titleBand(c.values.heading)],
    [
      'values',
      node(
        'multicolumn',
        { columns: 3, columnAlignment: 'left' },
        c.values.items.map(([title, body], i) =>
          column(`v${i + 1}`, title, body),
        ),
      ),
    ],
    [
      'process',
      beside(
        s,
        {
          eyebrow: c.process.eyebrow,
          variant: s.panel,
          side: 'right',
          second: true,
        },
        [
          ['h', heading(c.process.heading)],
          ['p', text(c.process.body)],
          ['cta', button(c.process.cta[0], c.process.cta[1])],
          ['more', button('Talk to us', '/contact', 'outline')],
        ],
      ),
    ],
    [
      'invite',
      node('promotional-banner', {
        title: c.invite.title,
        highlightText: c.invite.text,
        link: '/collections',
        backgroundColor: s.deep,
        textColor: s.deepText,
      }),
    ],
  ]);

export const contactPage = (s: PageStyle, c: ContactCopy): PageDocument =>
  page('classic', [
    [
      'intro',
      beside(s, { eyebrow: 'Contact', variant: s.panel, side: 'right' }, [
        ['h', heading(c.intro.heading, 'h1', s.image ? 'left' : 'center')],
        ['p', text(c.intro.body, s.image ? 'left' : 'center')],
        ['mail', button(c.intro.mail, EMAIL)],
        ['shop', button(c.intro.browse, '/collections', 'outline')],
      ]),
    ],
    ['detailsTitle', titleBand('Ways to reach us')],
    [
      'details',
      node('multicolumn', { columns: 3, columnAlignment: 'left' }, [
        column('visit', c.details.visit[0], c.details.visit[1]),
        column('write', c.details.write[0], c.details.write[1]),
        column('call', c.details.call[0], c.details.call[1]),
      ]),
    ],
    [
      'visit',
      beside(
        s,
        {
          eyebrow: c.visit.eyebrow,
          variant: 'plain',
          side: 'left',
          second: true,
        },
        [
          ['h', heading(c.visit.heading)],
          ['p', text(c.visit.body)],
          ['hours', text(c.visit.hours)],
          ['cta', button(c.visit.cta, EMAIL, 'outline')],
        ],
      ),
    ],
    [
      'questions',
      node(
        'collapsible-content',
        {
          eyebrow: 'Questions',
          heading: 'Before you write',
          subheading: c.questions.subheading,
          ctaLabel: 'Email us',
          ctaLink: EMAIL,
        },
        c.questions.items.map(([q, a], i) => faq(`q${i + 1}`, q, a)),
      ),
    ],
    [
      'browse',
      node('promotional-banner', {
        title: c.closing.title,
        highlightText: c.closing.text,
        link: '/collections',
        backgroundColor: s.deep,
        textColor: s.deepText,
      }),
    ],
  ]);

// ---- Atelier (fashion): an editorial campaign page, square corners, capitals ------------------------------------

const atelierStyle: PageStyle = {
  theme: 'atelier',
  image: 'hero.jpg',
  image2: 'story.svg',
  imageAlt:
    "Clothes from the season's collection, photographed in natural light",
  image2Alt: 'An illustration of the studio where the collection is made',
  hero: {
    variant: 'banner',
    alignment: 'left',
    height: 'large',
    overlay: 30,
    accentColor: '#9a3412',
  },
  panel: 'panel',
  deep: '#171717',
  deepText: '#faf7f2',
};

export const atelierAboutPage = (): PageDocument =>
  aboutPage(atelierStyle, {
    hero: {
      eyebrow: 'The house',
      heading: 'Cut with care, worn for years',
      subheading:
        'A small label making considered clothes in natural fabrics. This is who we are and how each piece is made.',
      cta: ['Shop the edit', '/collections'],
      more: ['Get in touch', '/contact'],
    },
    figures: [
      ['2014', 'The year the first collection was cut'],
      ['18', 'Ateliers and mills we work with'],
      ['100%', 'Natural and recycled fibres in every season'],
      ['2 a year', 'Collections, never more'],
    ],
    story: {
      eyebrow: 'Our story',
      heading: 'It began with a single well-cut coat',
      first:
        'We started with one idea: clothes that feel good the hundredth time you wear them, not just the first. Tell your own story here: who you are, why you started and what you hoped to change.',
      second:
        'We design in small runs and wait for the fabric to be right. If a piece is not ready, it does not go on sale.',
      cta: ['Shop the collection', '/collections'],
    },
    values: {
      eyebrow: 'What we stand for',
      heading: 'Three promises we keep',
      items: [
        [
          'Fewer, better',
          'Two collections a year, each one edited down until every piece earns its place.',
        ],
        [
          'Natural by default',
          'Wool, linen, cotton and silk, chosen for how they wear and how they age.',
        ],
        [
          'Made to be mended',
          'Spare buttons, clear care notes and a repair service, so a piece lasts.',
        ],
      ],
    },
    process: {
      eyebrow: 'How it is made',
      heading: 'From sketch to your wardrobe',
      body: 'Every pattern is cut and tested on a real person before it is sent to the maker. We visit the workshops, check the first samples and sign off each batch ourselves.',
      cta: ['See what is new', '/collections'],
    },
    invite: {
      title: 'Find the piece you will keep',
      text: 'New arrivals land every few weeks. Come and see what has just come in.',
    },
  });

export const atelierContactPage = (): PageDocument =>
  contactPage(atelierStyle, {
    intro: {
      heading: 'Write to the studio',
      body: 'A question about fit, fabric or an order? Write to us and a real person will reply within one working day.',
      mail: 'Email the studio',
      browse: 'Browse the collection',
    },
    details: {
      visit: ['Visit', '12 Placeholder Street\n\nYour City, 000000'],
      write: ['Write', 'hello@example.com\n\nWe reply within one working day.'],
      call: ['Call', '+00 000 000 0000\n\nMonday to Friday, 10am to 6pm.'],
    },
    visit: {
      eyebrow: 'The studio',
      heading: 'Come and try it on',
      body: 'Visit the studio to see the fabrics, try the new season and have anything altered to fit. Add your opening hours here.',
      hours: 'Tuesday to Friday  10am to 6pm\n\nSaturday  11am to 5pm',
      cta: 'Book a fitting',
    },
    questions: {
      subheading: 'A few answers that save you waiting. Still stuck? Email us.',
      items: [
        [
          'How do I find my size?',
          'Each piece lists its measurements. If you are between sizes, write to us and we will help you choose. Add your own size guide here.',
        ],
        [
          'How long does delivery take?',
          'Most orders leave the studio within two working days. Add your own delivery times and costs here.',
        ],
        [
          'Can I return something?',
          'Yes, unworn and with its tags within 14 days. Add your own returns policy here.',
        ],
        [
          'How should I care for my order?',
          'Each piece has care notes on its page and on the label. Add any general advice you give your customers here.',
        ],
      ],
    },
    closing: {
      title: 'Still looking?',
      text: 'The new collection is always a click away.',
    },
  });

// ---- Voltage (electronics): a clear, spec-minded split page --------------------------------------------------------

const voltageStyle: PageStyle = {
  theme: 'voltage',
  image: 'hero.svg',
  image2: 'spotlight.svg',
  imageAlt: 'An illustration of phones, headphones and other devices',
  image2Alt: 'An illustration of a featured device',
  hero: {
    variant: 'split',
    alignment: 'left',
    height: 'medium',
    accentColor: '#2563eb',
  },
  panel: 'panel',
  deep: '#0f172a',
  deepText: '#f8fafc',
};

export const voltageAboutPage = (): PageDocument =>
  aboutPage(voltageStyle, {
    hero: {
      heading: 'Technology you can rely on',
      subheading:
        'We sell devices we have tested ourselves, with straight answers and support that does not disappear after the sale.',
      cta: ['Shop devices', '/collections'],
      more: ['Talk to an expert', '/contact'],
    },
    figures: [
      ['2016', 'The year we shipped our first order'],
      ['300+', 'Products tested before they reach the shelf'],
      ['24 hours', 'Typical time for an order to leave us'],
      ['1 year', 'Warranty on every device'],
    ],
    story: {
      eyebrow: 'Our story',
      heading: 'Started by people who read the spec sheet',
      first:
        'We began as a small team who were tired of vague listings and unanswered questions. Tell your own story here: who you are, why you started and what you want buyers to expect from you.',
      second:
        'Every product page says what a device does, what it does not, and what is in the box. If we would not recommend it to a friend, we do not stock it.',
      cta: ['Shop best sellers', '/collections'],
    },
    values: {
      eyebrow: 'What we stand for',
      heading: 'Three promises we keep',
      items: [
        [
          'Genuine products',
          'Sourced only from authorised distributors, with proof of purchase for every order.',
        ],
        [
          'Honest advice',
          'Clear specifications and plain-language comparisons, not marketing claims.',
        ],
        [
          'Support that stays',
          'Setup help, warranty claims and repairs handled by people who know the product.',
        ],
      ],
    },
    process: {
      eyebrow: 'How we choose',
      heading: 'Tested before it is listed',
      body: 'New devices are unboxed, set up and used for a week before we decide to stock them. We note what works, what is missing and who each one is really for.',
      cta: ['See what is new', '/collections'],
    },
    invite: {
      title: 'Find your next device',
      text: 'New arrivals and restocks are added every week.',
    },
  });

export const voltageContactPage = (): PageDocument =>
  contactPage(voltageStyle, {
    intro: {
      heading: 'Talk to a person who knows the product',
      body: 'A question about compatibility, an order or a warranty claim? Write to us and we will reply within one working day.',
      mail: 'Email support',
      browse: 'Browse devices',
    },
    details: {
      visit: ['Visit', '12 Placeholder Street\n\nYour City, 000000'],
      write: [
        'Write',
        'support@example.com\n\nWe reply within one working day.',
      ],
      call: ['Call', '+00 000 000 0000\n\nMonday to Friday, 9am to 6pm.'],
    },
    visit: {
      eyebrow: 'The store',
      heading: 'See it before you buy it',
      body: 'Pick up an order, try a device in your hand or bring something in for a warranty check. Add your opening hours here.',
      hours: 'Monday to Friday  9am to 6pm\n\nSaturday  10am to 4pm',
      cta: 'Plan a visit',
    },
    questions: {
      subheading:
        'Quick answers on delivery, warranty and returns. Still stuck? Email us.',
      items: [
        [
          'Is the product genuine and under warranty?',
          'Yes. Everything we sell comes from authorised distributors and includes the manufacturer or our own warranty. Add your warranty terms here.',
        ],
        [
          'How fast is delivery?',
          'Orders usually leave within 24 hours. Add your own delivery times and costs here.',
        ],
        [
          'Can I return a device?',
          'Yes, within seven days if it is unused and in its box. Add your own returns policy here.',
        ],
        [
          'Will it work with my other devices?',
          'Each product page lists what it works with. If you are unsure, write to us before you order and we will check.',
        ],
      ],
    },
    closing: {
      title: 'Still comparing?',
      text: 'New devices are added every week.',
    },
  });

// ---- Lumière (beauty): soft, centred, calm -------------------------------------------------------------------------

const lumiereStyle: PageStyle = {
  theme: 'lumiere',
  image: 'hero.svg',
  image2: 'ritual.svg',
  imageAlt: 'A soft illustration for the skincare range',
  image2Alt: 'An illustration of a calm, three-step skincare routine',
  hero: {
    variant: 'banner',
    alignment: 'center',
    height: 'medium',
    textTone: 'dark',
    overlay: 0,
    accentColor: '#9d4a5b',
  },
  panel: 'plain',
  deep: '#9d4a5b',
  deepText: '#fdf8f6',
};

export const lumiereAboutPage = (): PageDocument =>
  aboutPage(lumiereStyle, {
    hero: {
      heading: 'Skincare, made gently',
      subheading:
        'Simple formulas, kind ingredients and a routine that feels like a pause in your day.',
      cta: ['Discover skincare', '/collections'],
      more: ['Ask our team', '/contact'],
    },
    figures: [
      ['2018', 'The year we poured our first batch'],
      ['12', 'Ingredients or fewer in most formulas'],
      ['0', 'Harsh fragrances, ever'],
      ['9 in 10', 'Customers who reorder'],
    ],
    story: {
      eyebrow: 'Our story',
      heading: 'It started with sensitive skin',
      first:
        'We began by making what we could not find: gentle products that actually worked. Tell your own story here: who you are, why you started and what you hope your customers feel.',
      second:
        'Every formula is tested on real skin and refined until it earns a place in the range. If it does not feel right, it does not leave the lab.',
      cta: ['Shop the range', '/collections'],
    },
    values: {
      eyebrow: 'What we stand for',
      heading: 'Three promises we keep',
      items: [
        [
          'Kind to skin',
          'Gentle, thoughtfully chosen ingredients, with nothing added that does not need to be there.',
        ],
        [
          'Honestly made',
          'Small batches, clear ingredient lists and results we are happy to talk about.',
        ],
        [
          'Good for the planet',
          'Recyclable packaging and refills wherever we can offer them.',
        ],
      ],
    },
    process: {
      eyebrow: 'The ritual',
      heading: 'A routine in three simple steps',
      body: 'Cleanse, treat and protect. We keep the routine short so you can keep it up, and we are always happy to help you choose where to start.',
      cta: ['Build your routine', '/collections'],
    },
    invite: {
      title: 'Find your ritual',
      text: 'New formulas and limited editions arrive through the year.',
    },
  });

export const lumiereContactPage = (): PageDocument =>
  contactPage(lumiereStyle, {
    intro: {
      heading: 'We would love to hear from you',
      body: 'A question about a product, your skin or an order? Write to us and we will reply within one working day.',
      mail: 'Email us',
      browse: 'Browse skincare',
    },
    details: {
      visit: ['Visit', '12 Placeholder Street\n\nYour City, 000000'],
      write: ['Write', 'hello@example.com\n\nWe reply within one working day.'],
      call: ['Call', '+00 000 000 0000\n\nMonday to Friday, 10am to 6pm.'],
    },
    visit: {
      eyebrow: 'The boutique',
      heading: 'Come and find your match',
      body: 'Visit us for a skin consultation and to try the range before you choose. Add your opening hours here.',
      hours: 'Tuesday to Saturday  10am to 6pm',
      cta: 'Book a consultation',
    },
    questions: {
      subheading:
        'A few answers that save you waiting. Still unsure? Email us.',
      items: [
        [
          'Is it suitable for sensitive skin?',
          'Our formulas are made to be gentle, but everyone is different. Each product page lists its ingredients, and we are happy to advise. Edit this answer to suit your range.',
        ],
        [
          'How long does delivery take?',
          'Most orders leave us within two working days. Add your own delivery times and costs here.',
        ],
        [
          'Can I return a product?',
          'Yes. If it is unopened, within 14 days. If it did not agree with your skin, tell us and we will make it right. Add your own policy here.',
        ],
        [
          'Do you offer samples?',
          'We include samples with most orders. Edit or remove this answer to suit your shop.',
        ],
      ],
    },
    closing: {
      title: 'Still choosing?',
      text: 'Our team is happy to help you find where to start.',
    },
  });

// ---- Haven (furniture): warm and spacious, rooms and craft ------------------------------------------------------------

const havenStyle: PageStyle = {
  theme: 'haven',
  image: 'hero-1.jpg',
  image2: 'craft.svg',
  imageAlt: 'A living room furnished with solid wood furniture',
  image2Alt: 'An illustration of furniture being made by hand in the workshop',
  hero: {
    variant: 'banner',
    alignment: 'left',
    height: 'large',
    overlay: 35,
    accentColor: '#c08552',
  },
  panel: 'panel',
  deep: '#3f5d45',
  deepText: '#f6f3ee',
};

export const havenAboutPage = (): PageDocument =>
  aboutPage(havenStyle, {
    hero: {
      heading: 'Furniture for the way you live',
      subheading:
        'Solid wood, honest joinery and designs that settle into a home and stay for decades.',
      cta: ['Explore the rooms', '/collections'],
      more: ['Visit the showroom', '/contact'],
    },
    figures: [
      ['1998', 'The year the workshop opened'],
      ['25', 'Craftspeople in our workshop'],
      ['10 years', 'Guarantee on every frame'],
      ['15,000', 'Homes furnished'],
    ],
    story: {
      eyebrow: 'Our story',
      heading: 'Made slowly, kept for a lifetime',
      first:
        'We began with a single bench and a belief that a piece of furniture should outlast its trend. Tell your own story here: who you are, why you started and what you hope a home feels like.',
      second:
        'We use solid timber, natural finishes and joints that are meant to be repaired, not replaced. Each piece carries the mark of the person who made it.',
      cta: ['Shop the collection', '/collections'],
    },
    values: {
      eyebrow: 'What we stand for',
      heading: 'Three promises we keep',
      items: [
        [
          'Solid, not veneer',
          'Responsibly sourced timber, chosen for strength and the way it ages.',
        ],
        [
          'Built to be repaired',
          'Joinery that can be tightened, refinished and passed on.',
        ],
        [
          'Delivered with care',
          'White-glove delivery, assembly and the packaging taken away again.',
        ],
      ],
    },
    process: {
      eyebrow: 'The workshop',
      heading: 'From timber to your living room',
      body: 'Every frame is cut, joined and finished by hand in our workshop. You are welcome to visit, see a piece being made and talk to the person making it.',
      cta: ['See what is new', '/collections'],
    },
    invite: {
      title: 'Find the piece for your room',
      text: 'New designs and finishes arrive every season.',
    },
  });

export const havenContactPage = (): PageDocument =>
  contactPage(havenStyle, {
    intro: {
      heading: 'Come and talk about your room',
      body: 'Planning a room, choosing a finish or checking on a delivery? Write to us and we will reply within one working day.',
      mail: 'Email the showroom',
      browse: 'Browse the collection',
    },
    details: {
      visit: ['Showroom', '12 Placeholder Street\n\nYour City, 000000'],
      write: ['Write', 'hello@example.com\n\nWe reply within one working day.'],
      call: ['Call', '+00 000 000 0000\n\nMonday to Friday, 9am to 6pm.'],
    },
    visit: {
      eyebrow: 'The showroom',
      heading: 'Sit on it before you decide',
      body: 'See the pieces in a real room, feel the finishes and talk it through with someone who builds them. Add your opening hours here.',
      hours: 'Tuesday to Friday  10am to 6pm\n\nSaturday  10am to 4pm',
      cta: 'Book a visit',
    },
    questions: {
      subheading: 'A few answers that save you waiting. Still stuck? Email us.',
      items: [
        [
          'How long does delivery take?',
          'Made-to-order pieces take a few weeks, and in-stock pieces ship sooner. Add your own delivery times and costs here.',
        ],
        [
          'Is assembly included?',
          'Yes. Our team brings the piece in, assembles it and takes the packaging away. Edit this answer to suit your shop.',
        ],
        [
          'Can I return furniture?',
          'Yes, within 14 days if it is unused. Add your own returns policy here.',
        ],
        [
          'Can I see a sample of the finish?',
          'We send small finish samples free of charge. Write to us and we will post some.',
        ],
      ],
    },
    closing: {
      title: 'Still planning?',
      text: 'New pieces and finishes arrive every season.',
    },
  });

// ---- Freshly (grocery): quick to scan, plain words, delivery first ------------------------------------------------------

const freshlyStyle: PageStyle = {
  theme: 'freshly',
  image: 'hero.jpg',
  imageAlt: 'Fresh fruit and vegetables ready to be delivered',
  hero: {
    variant: 'split',
    alignment: 'left',
    height: 'medium',
    accentColor: '#15803d',
  },
  panel: 'panel',
  deep: '#15803d',
  deepText: '#ffffff',
};

export const freshlyAboutPage = (): PageDocument =>
  aboutPage(freshlyStyle, {
    hero: {
      heading: 'Fresh food, from our shelves to your door',
      subheading:
        'Good groceries from growers and producers we know, delivered when you need them.',
      cta: ['Start shopping', '/collections'],
      more: ['Contact us', '/contact'],
    },
    figures: [
      ['2015', 'The year we opened our first store'],
      ['60+', 'Local growers and producers'],
      ['Same day', 'Delivery on orders before 6pm'],
      ['20,000', 'Orders delivered with a smile'],
    ],
    story: {
      eyebrow: 'Our story',
      heading: 'It began with a market stall',
      first:
        'We started by selling what was in season from one small stall. Tell your own story here: who you are, why you started and what you want your neighbours to find on your shelves.',
      second:
        'Today we still pick, pack and check every order ourselves, so what arrives is what we would put in our own basket.',
      cta: ['Shop fresh today', '/collections'],
    },
    values: {
      eyebrow: 'What we stand for',
      heading: 'Three promises we keep',
      items: [
        [
          'Fresh, or free',
          'If something is not as fresh as it should be, we replace it or refund it.',
        ],
        [
          'Local first',
          'We buy from nearby growers whenever we can, and say where things come from.',
        ],
        [
          'On time',
          'Choose a delivery slot that suits you, and we keep to it.',
        ],
      ],
    },
    process: {
      eyebrow: 'How it works',
      heading: 'From the farm to your kitchen',
      body: 'Produce arrives each morning, is checked by hand and packed cold. Orders are packed to your slot and leave on our own vans, so nothing waits in a warehouse.',
      cta: ["See today's offers", '/collections'],
    },
    invite: {
      title: 'Stock up on fresh favourites',
      text: 'New offers and seasonal produce arrive every day.',
    },
  });

export const freshlyContactPage = (): PageDocument =>
  contactPage(freshlyStyle, {
    intro: {
      heading: 'Questions about your order?',
      body: 'Need to change a delivery, report a problem or ask about an item? Write to us and we will reply quickly.',
      mail: 'Email us',
      browse: 'Start shopping',
    },
    details: {
      visit: ['Visit', '12 Placeholder Street\n\nYour City, 000000'],
      write: ['Write', 'hello@example.com\n\nWe reply the same day.'],
      call: ['Call', '+00 000 000 0000\n\nEvery day, 7am to 9pm.'],
    },
    visit: {
      eyebrow: 'The store',
      heading: 'Pop in any day',
      body: 'Pick up your order, choose your own produce or just say hello. Add your opening hours here.',
      hours: 'Every day  7am to 9pm',
      cta: 'Plan a visit',
    },
    questions: {
      subheading:
        'Quick answers on delivery, freshness and refunds. Still stuck? Email us.',
      items: [
        [
          'When will my order arrive?',
          'Order before 6pm for same-day delivery, or choose a slot at checkout. Add your own delivery areas, times and costs here.',
        ],
        [
          'What if something is not fresh?',
          'Tell us within 24 hours and we will replace it or refund it. Add your own policy here.',
        ],
        [
          'Is there a minimum order?',
          'Add your minimum order and free-delivery threshold here, or remove this answer.',
        ],
        [
          'Can I change my order?',
          'Yes, until it is packed. Write to us as soon as you can and we will update it.',
        ],
      ],
    },
    closing: {
      title: 'Ready to fill your basket?',
      text: 'Fresh offers are added every day.',
    },
  });

// ---- Plain (general): quiet, text only, nothing to fight with your own pictures --------------------------------------------

const plainStyle: PageStyle = {
  theme: 'plain',
  image: null,
  imageAlt: '',
  hero: {
    variant: 'classic',
    alignment: 'center',
    height: 'small',
    accentColor: '#111827',
  },
  panel: 'plain',
  deep: '#111827',
  deepText: '#ffffff',
};

export const plainAboutPage = (): PageDocument =>
  aboutPage(plainStyle, {
    hero: {
      heading: 'About us',
      subheading:
        'Who we are, what we sell and why we do it. Replace these words with your own.',
      cta: ['Browse the shop', '/collections'],
      more: ['Get in touch', '/contact'],
    },
    figures: [
      ['2020', 'The year we started'],
      ['500+', 'Products in our range'],
      ['10,000', 'Orders sent'],
      ['4.8', 'Average customer rating'],
    ],
    story: {
      eyebrow: 'Our story',
      heading: 'How we started',
      first:
        'Tell your customers who you are, how you started and what you stand for. A few honest sentences go further than a long page.',
      second:
        'Add what makes your shop different: where your products come from, who makes them and how you look after your customers.',
      cta: ['Shop now', '/collections'],
    },
    values: {
      eyebrow: 'What we stand for',
      heading: 'Three promises we keep',
      items: [
        [
          'Quality',
          'Say how you choose your products and what you will not sell.',
        ],
        [
          'Fair prices',
          'Say how you price things and what customers can expect.',
        ],
        [
          'Good service',
          'Say how quickly you reply and how you put things right.',
        ],
      ],
    },
    process: {
      eyebrow: 'How we work',
      heading: 'From order to your door',
      body: 'Explain how an order is picked, packed and sent, and what customers can expect along the way.',
      cta: ['See the range', '/collections'],
    },
    invite: {
      title: 'Take a look around',
      text: 'New products are added regularly.',
    },
  });

export const plainContactPage = (): PageDocument =>
  contactPage(plainStyle, {
    intro: {
      heading: 'Contact us',
      body: 'A question about a product or an order? Write to us and we will reply within one working day.',
      mail: 'Email us',
      browse: 'Browse the shop',
    },
    details: {
      visit: ['Visit', '12 Placeholder Street\n\nYour City, 000000'],
      write: ['Write', 'hello@example.com\n\nWe reply within one working day.'],
      call: ['Call', '+00 000 000 0000\n\nMonday to Friday, 9am to 6pm.'],
    },
    visit: {
      eyebrow: 'Opening hours',
      heading: 'Visit us',
      body: 'Add your address and opening hours here, or remove this section if you only sell online.',
      hours: 'Monday to Friday  9am to 6pm\n\nSaturday  10am to 4pm',
      cta: 'Email us first',
    },
    questions: {
      subheading: 'A few answers that save you waiting. Still stuck? Email us.',
      items: [
        [
          'How long does delivery take?',
          'Add your own delivery times and costs here.',
        ],
        ['Can I return something?', 'Add your own returns policy here.'],
        ['How can I pay?', 'Add the payment methods you accept here.'],
        [
          'How do I track my order?',
          'Add how customers can follow their order here.',
        ],
      ],
    },
    closing: {
      title: 'Still browsing?',
      text: 'New products are added regularly.',
    },
  });
