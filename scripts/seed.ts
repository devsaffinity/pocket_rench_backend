/**
 * Seeds master data (cities, trades, specialties, brands, certifications, skills).
 *   npm run seed            → catalog only (safe to re-run; upserts)
 *   npm run seed -- --demo  → also demo accounts for the mobile team (never run against production)
 */
import bcrypt from 'bcryptjs';
import { connectDb, disconnectDb } from '../src/config/db';
import { isProd } from '../src/config/env';
import { CatalogItem, type CatalogType } from '../src/modules/catalog/catalog.model';
import { refreshMechanicListing } from '../src/modules/mechanics/listing';
import { MechanicProfile } from '../src/modules/mechanics/mechanic.model';
import { Offer } from '../src/modules/mechanics/offer.model';
import { DEFAULT_SERVICES, Service } from '../src/modules/mechanics/service.model';
import { User } from '../src/modules/users/user.model';
import { slugify } from '../src/utils/validation';

const CITIES: [string, string, number, number][] = [
  ['Dallas', 'TX', 32.7767, -96.797],
  ['Fort Worth', 'TX', 32.7555, -97.3308],
  ['Arlington', 'TX', 32.7357, -97.1081],
  ['Plano', 'TX', 33.0198, -96.6989],
  ['Houston', 'TX', 29.7604, -95.3698],
  ['Austin', 'TX', 30.2672, -97.7431],
  ['San Antonio', 'TX', 29.4241, -98.4936],
  ['Los Angeles', 'CA', 34.0522, -118.2437],
  ['San Francisco', 'CA', 37.7749, -122.4194],
  ['San Diego', 'CA', 32.7157, -117.1611],
  ['San Jose', 'CA', 37.3382, -121.8863],
  ['Sacramento', 'CA', 38.5816, -121.4944],
  ['New York', 'NY', 40.7128, -74.006],
  ['Chicago', 'IL', 41.8781, -87.6298],
  ['Detroit', 'MI', 42.3314, -83.0458],
  ['Phoenix', 'AZ', 33.4484, -112.074],
  ['Philadelphia', 'PA', 39.9526, -75.1652],
  ['Seattle', 'WA', 47.6062, -122.3321],
  ['Denver', 'CO', 39.7392, -104.9903],
  ['Atlanta', 'GA', 33.749, -84.388],
  ['Miami', 'FL', 25.7617, -80.1918],
  ['Orlando', 'FL', 28.5383, -81.3792],
  ['Tampa', 'FL', 27.9506, -82.4572],
  ['Boston', 'MA', 42.3601, -71.0589],
  ['Las Vegas', 'NV', 36.1699, -115.1398],
  ['Portland', 'OR', 45.5152, -122.6784],
  ['Nashville', 'TN', 36.1627, -86.7816],
  ['Charlotte', 'NC', 35.2271, -80.8431],
  ['Minneapolis', 'MN', 44.9778, -93.265],
  ['Columbus', 'OH', 39.9612, -82.9988],
  ['Indianapolis', 'IN', 39.7684, -86.1581],
  ['Kansas City', 'MO', 39.0997, -94.5786],
  ['St. Louis', 'MO', 38.627, -90.1994],
  ['Salt Lake City', 'UT', 40.7608, -111.891],
  ['Oklahoma City', 'OK', 35.4676, -97.5164],
  ['Washington', 'DC', 38.9072, -77.0369],
  ['Baltimore', 'MD', 39.2904, -76.6122],
];

const LISTS: Record<Exclude<CatalogType, 'city'>, string[]> = {
  trade: [
    'Automotive Technician',
    'Automotive Repair',
    'Diesel Technician',
    'Heavy Equipment Mechanic',
    'Auto Electrician',
    'Collision & Body Technician',
    'Transmission Specialist',
    'Fleet Mechanic',
    'Motorcycle Mechanic',
  ],
  specialty: [
    'Engine',
    'Transmission',
    'Electrical',
    'Diagnostics',
    'Diesel',
    'Bodywork',
    'A/C Systems',
    'Heavy Machinery',
    'Brakes & Rotors',
    'Fuel Systems',
    'Exhaust',
    'Suspension',
    'Steering',
    'Cooling Systems',
    'Hybrid/EV',
    'Battery',
    'Chassis',
  ],
  brand: [
    'Toyota', 'Ford', 'Chevrolet', 'Honda', 'BMW', 'Tesla', 'Nissan', 'Hyundai', 'Kia', 'Jeep', 'Dodge', 'Ram',
    'GMC', 'Subaru', 'Volkswagen', 'Mercedes-Benz', 'Audi', 'Lexus', 'Mazda', 'Volvo', 'Cadillac', 'Buick',
    'Chrysler', 'Acura', 'Infiniti', 'Porsche', 'Land Rover', 'Mitsubishi', 'Lincoln', 'Caterpillar',
    'John Deere', 'Freightliner', 'Peterbilt', 'Kenworth',
  ],
  certification: [
    'ASE Certified',
    'ASE Master Technician',
    'Diesel Specialist',
    'Hybrid/EV Safety',
    'State Safety Inspector',
    'AC Delco Trained',
    'EPA Section 608',
    'EPA Section 609',
    'Snap-on Diagnostics',
    'Toyota T-TEN',
    'Ford ASSET',
    'I-CAR',
  ],
  skill: [
    'OBD-II Diagnostics',
    'Brake Systems',
    'Fuel Injection Tuning',
    'Wheel Alignment',
    'Oscilloscope Analysis',
    'CAN-bus Debugging',
    'Electrical Systems',
    'Engine Diagnostics',
    'Engine Rebuild',
    'Transmission Repair',
    'A/C Recharge',
    'ECU Programming',
    'Welding',
  ],
};

const SLUG_OVERRIDES: Record<string, string> = { 'A/C Systems': 'ac', 'Hybrid/EV': 'hybrid-ev', 'Brakes & Rotors': 'brakes' };

async function seedCatalog() {
  const ops = [
    ...CITIES.map(([name, state, lat, lng], i) => ({
      updateOne: {
        filter: { type: 'city', slug: slugify(`${name}-${state}`) },
        update: {
          $set: { name, meta: { state, country: 'US' }, location: { type: 'Point', coordinates: [lng, lat] }, sortOrder: i },
          $setOnInsert: { isActive: true },
        },
        upsert: true,
      },
    })),
    ...Object.entries(LISTS).flatMap(([type, names]) =>
      names.map((name, i) => ({
        updateOne: {
          filter: { type, slug: SLUG_OVERRIDES[name] ?? slugify(name.replace('/', '-')) },
          update: { $set: { name, sortOrder: i }, $setOnInsert: { isActive: true } },
          upsert: true,
        },
      })),
    ),
  ];
  const res = await CatalogItem.bulkWrite(ops as Parameters<typeof CatalogItem.bulkWrite>[0]);
  console.log(`Catalog: ${res.upsertedCount} added, ${res.modifiedCount} updated`);
}

async function seedDemo() {
  if (isProd) throw new Error('Refusing to create demo accounts in production');
  const passwordHash = await bcrypt.hash('Password123', 12);
  const dallas = await CatalogItem.findOne({ type: 'city', slug: 'dallas-tx' }).lean();
  const la = await CatalogItem.findOne({ type: 'city', slug: 'los-angeles-ca' }).lean();

  await User.updateOne(
    { email: 'customer@demo.pocketwrench.app' },
    {
      $setOnInsert: {
        role: 'customer',
        fullName: 'Jess Monroe',
        passwordHash,
        emailVerified: true,
        phoneVerified: true,
        cityId: dallas?._id,
        onboardingCompleted: true,
        termsAcceptedAt: new Date(),
      },
    },
    { upsert: true },
  );

  const mechanics = [
    {
      email: 'mechanic@demo.pocketwrench.app',
      fullName: 'King Tom',
      city: dallas,
      workshopName: 'Anderson Auto Care',
      years: 12,
      primary: 'diagnostics',
      secondary: 'electrical',
      specialties: ['diagnostics', 'electrical', 'engine'],
      brands: [
        { brand: 'ford', areas: ['electrical', 'diagnostics'] },
        { brand: 'toyota', areas: ['engine', 'diagnostics'] },
        { brand: 'chevrolet', areas: [] },
      ],
      skills: ['obd-ii-diagnostics', 'electrical-systems', 'engine-diagnostics'],
      bio: 'Experienced automotive technician specializing in diagnostics and electrical systems.',
    },
    {
      email: 'mechanic2@demo.pocketwrench.app',
      fullName: 'Aisha Patel',
      city: la,
      workshopName: 'Patel Body Works',
      years: 12,
      primary: 'bodywork',
      secondary: 'suspension',
      specialties: ['bodywork', 'suspension'],
      brands: [{ brand: 'honda', areas: ['bodywork'] }],
      skills: ['welding', 'wheel-alignment'],
      bio: 'Collision and body specialist.',
    },
  ];

  for (const m of mechanics) {
    const user = await User.findOneAndUpdate(
      { email: m.email },
      {
        $setOnInsert: {
          role: 'mechanic',
          fullName: m.fullName,
          passwordHash,
          emailVerified: true,
          phoneVerified: true,
          cityId: m.city?._id,
          onboardingCompleted: true,
          termsAcceptedAt: new Date(),
        },
      },
      { upsert: true, returnDocument: 'after' },
    );
    await MechanicProfile.updateOne(
      { userId: user!._id },
      {
        $set: {
          displayName: m.fullName,
          workshopName: m.workshopName,
          trade: 'automotive-technician',
          yearsExperience: m.years,
          bio: m.bio,
          cityId: m.city?._id,
          specialties: m.specialties,
          primarySpecialty: m.primary,
          secondarySpecialty: m.secondary,
          brands: m.brands,
          skills: m.skills,
          onboarding: { experience: true, vehicles: true, expertise: true, documents: true, submittedAt: new Date() },
          verificationStatus: 'verified',
          verifiedAt: new Date(),
          stats: { requestsHelped: 24, helpfulCount: 18, ratingCount: 10, ratingSum: 49, avgRating: 4.9 },
        },
      },
      { upsert: true },
    );
    const prices = { standard: 10000, urgent: 15000, video: 20000 } as const;
    for (const [kind, priceCents] of Object.entries(prices) as [keyof typeof prices, number][]) {
      const def = DEFAULT_SERVICES[kind];
      await Service.updateOne(
        { mechanicId: user!._id, kind },
        {
          $setOnInsert: {
            name: def.name,
            description: def.description,
            replyWithinHours: def.replyWithinHours,
            priceCents,
            isActive: true,
            showOnProfile: true,
            sortOrder: ['standard', 'urgent', 'video'].indexOf(kind),
          },
        },
        { upsert: true },
      );
    }
    const standard = await Service.findOne({ mechanicId: user!._id, kind: 'standard' }).lean();
    await Offer.updateOne(
      { mechanicId: user!._id, title: '20% off your first question' },
      {
        $setOnInsert: {
          type: 'percent',
          percentOff: 20,
          serviceIds: [standard!._id],
          audience: 'new_customers',
          startsAt: new Date(),
          endsAt: new Date(Date.UTC(new Date().getUTCFullYear(), 11, 31, 23, 59)),
        },
      },
      { upsert: true },
    );
    await refreshMechanicListing(user!._id);
  }
  console.log('Demo accounts (password: Password123):');
  console.log('  customer@demo.pocketwrench.app');
  console.log('  mechanic@demo.pocketwrench.app  (verified, Dallas)');
  console.log('  mechanic2@demo.pocketwrench.app (verified, Los Angeles)');
}

async function main() {
  await connectDb();
  await seedCatalog();
  if (process.argv.includes('--demo')) await seedDemo();
  await disconnectDb();
}

main().catch(async (err) => {
  console.error(err);
  await disconnectDb();
  process.exit(1);
});
