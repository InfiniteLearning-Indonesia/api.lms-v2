import type { DocumentKind } from './entities/certificate-issuance.entity';

export interface Issuer {
  place: string;
  issuedOn: string;
  signatoryName: string;
  signatoryTitle: string;
}
export interface Skill {
  id: string;
  name: string;
  category: 'Hard Skill' | 'Soft Skill';
  description: string;
}
export interface OfficialMetadata {
  program: {
    name: string;
    batchName: string;
    startDate: string;
    endDate: string;
  };
  issuance: Record<DocumentKind, Issuer>;
  skills: readonly Skill[];
}

const BATCH_11_ID = '0f7c7b1c-5912-478c-8743-229566650de0';
const WEB_PROGRAM_ID = '0871a88a-ecef-4c82-be60-f5cacf2a0917';
const AI_PROGRAM_ID = '9540dd85-677f-493f-b3fc-6a8fbbbb84ec';
const GAME_PROGRAM_ID = '691cf64d-d17a-43e9-98ca-178abee97082';

const batch11Issuer: Issuer = {
  place: 'Batam',
  issuedOn: '2026-12-31',
  signatoryName: 'Ari Nugrahanto, B.ED, M.Sc',
  signatoryTitle: 'Program Director',
};

const sharedSoftSkills: readonly Skill[] = [
  {
    id: '86f5e331-0266-4af4-9fec-efb13b4cbf71',
    name: 'CCA : Communication, Collaboration dan Adaptive',
    category: 'Soft Skill',
    description:
      'Able to communicate effectively in professional environments through public speaking, storytelling, presentation, questioning techniques, and pitching. Demonstrates strong collaboration skills and adaptability when working in teams.',
  },
  {
    id: 'f05d37b5-2950-4113-825f-8b09b7bdc593',
    name: 'Professional - Career Coaching',
    category: 'Soft Skill',
    description:
      'Demonstrates career readiness through portfolio preparation, professional branding, interview practice, and workplace communication.',
  },
];

const sharedProductResearch: Skill = {
  id: '640ab286-18df-43eb-a260-02398e1b39ab',
  name: 'Product Research',
  category: 'Hard Skill',
  description:
    'Able to conduct user and market research, validate product assumptions, and synthesize insights to guide product decisions.',
};

const webMetadata: OfficialMetadata = {
  program: {
    name: 'Web Development and UI/UX Design',
    batchName: 'Program Mandiri Batch 11',
    startDate: '2026-08-03',
    endDate: '2026-12-21',
  },
  issuance: { kelulusan: batch11Issuer, magang: batch11Issuer },
  skills: [
    {
      id: '708ff531-c104-4be6-af61-ff0f1319f9b9',
      name: 'Frontend Development',
      category: 'Hard Skill',
      description:
        'Able to build responsive, accessible, and interactive web user interfaces using modern frontend frameworks and web standards.',
    },
    {
      id: '7d30dd24-af1d-408c-9471-a325a957fbfe',
      name: 'Backend Development',
      category: 'Hard Skill',
      description:
        'Able to design and implement server-side APIs, business logic, authentication, and database integrations for production web applications.',
    },
    {
      id: 'ee91b367-a7b4-4ba7-984c-7d91ff2df15c',
      name: 'User Interface Design',
      category: 'Hard Skill',
      description:
        'Able to design clean, consistent visual interfaces, design systems, and interactive prototypes aligned with industry standards.',
    },
    {
      id: '55e455af-61f5-4404-99c2-05ce61a3a649',
      name: 'User Experience Design',
      category: 'Hard Skill',
      description:
        'Able to apply user-centered design thinking, information architecture, wireframing, and usability testing to solve real user problems.',
    },
    {
      id: 'ef3d5df5-b5c4-4bcb-ad9a-9185595e9d04',
      name: 'Database Concept',
      category: 'Hard Skill',
      description:
        'Understands relational data modeling, schema design, indexing, and efficient querying to support reliable application persistence.',
    },
    {
      id: 'ee3e9f3e-3d4b-4cf3-859f-092d3072f89e',
      name: 'Technical Tools',
      category: 'Hard Skill',
      description:
        'Proficient in collaborative engineering tools including version control, package management, debugging, and deployment workflows.',
    },
    sharedProductResearch,
    {
      id: '501f0e4c-deac-476f-87a6-01c71d11f4cb',
      name: 'Project Management',
      category: 'Soft Skill',
      description:
        'Understands Agile and Scrum methodologies and can support project planning, task management, team coordination, and leadership activities to ensure project objectives are achieved effectively.',
    },
    ...sharedSoftSkills,
  ],
};

const aiMetadata: OfficialMetadata = {
  program: {
    name: 'AI Development',
    batchName: 'Program Mandiri Batch 11',
    startDate: '2026-08-03',
    endDate: '2026-12-21',
  },
  issuance: { kelulusan: batch11Issuer, magang: batch11Issuer },
  skills: [
    {
      id: 'f9fd4445-cc25-41b5-bdd8-23ef887c3521',
      name: 'Agentic AI',
      category: 'Hard Skill',
      description:
        'Able to design and orchestrate autonomous AI agents with tool use, reasoning workflows, and structured evaluation.',
    },
    {
      id: '1901b748-779d-4e95-9b25-1caf811b3ae0',
      name: 'AI Deployment',
      category: 'Hard Skill',
      description:
        'Able to package, serve, monitor, and maintain AI models and services reliably in production environments.',
    },
    {
      id: 'e2515cf2-522f-442d-83a2-1f1ae2cd6356',
      name: 'AI Developer Tools',
      category: 'Hard Skill',
      description:
        'Proficient in modern AI engineering ecosystems, experiment tracking, APIs, and collaborative development workflows.',
    },
    {
      id: 'd028aa80-62bf-4079-a452-68a02ee5a4b1',
      name: 'Data Engineering',
      category: 'Hard Skill',
      description:
        'Able to collect, clean, transform, and structure datasets into reliable pipelines for analytics and machine learning.',
    },
    {
      id: '8ee642ba-3893-4d56-9b0f-a17d2295f0d8',
      name: 'Generative AI',
      category: 'Hard Skill',
      description:
        'Able to build practical applications leveraging large language and multimodal generative models with effective prompt engineering.',
    },
    {
      id: '636b39ee-0004-4d90-aeb9-36a2b3d1cb9b',
      name: 'Machine Learning',
      category: 'Hard Skill',
      description:
        'Understands core supervised and unsupervised machine learning algorithms, model training, validation, and performance tuning.',
    },
    {
      id: 'f808574e-ee38-4bcc-88b5-b8027dd81665',
      name: 'RAG Systems',
      category: 'Hard Skill',
      description:
        'Able to design retrieval-augmented generation pipelines with embeddings, vector search, and grounded response evaluation.',
    },
    sharedProductResearch,
    ...sharedSoftSkills,
  ],
};

const gameMetadata: OfficialMetadata = {
  program: {
    name: 'Game Development',
    batchName: 'Program Mandiri Batch 11',
    startDate: '2026-08-03',
    endDate: '2026-12-21',
  },
  issuance: { kelulusan: batch11Issuer, magang: batch11Issuer },
  skills: [
    {
      id: '13645842-1012-4281-8fc2-25a03390cc33',
      name: 'Game Art and Asset Creation',
      category: 'Hard Skill',
      description:
        'Able to create and integrate 2D/3D visual assets, environments, and animations tailored to game aesthetic direction.',
    },
    {
      id: 'ff82e1ad-8d06-4ab3-a8d3-eb429ae391b3',
      name: 'Game Audio and Sound Design',
      category: 'Hard Skill',
      description:
        'Able to design and implement sound effects, ambience, and audio cues that enhance player immersion and feedback.',
    },
    {
      id: '0a266910-4210-4114-82fc-8ff3ea8ce9a0',
      name: 'Game Design and Narrative',
      category: 'Hard Skill',
      description:
        'Able to craft engaging core game loops, mechanics, level progression, and cohesive narrative experiences.',
    },
    {
      id: 'f0c8f949-242f-4e73-9f93-cdd066660365',
      name: 'Game Dev Challenge',
      category: 'Hard Skill',
      description:
        'Able to prototype, iterate, and deliver playable game builds collaboratively under real production constraints.',
    },
    {
      id: '09a9fcab-db78-48f8-a47f-af2635fccf90',
      name: 'Game Development with Unity',
      category: 'Hard Skill',
      description:
        'Proficient in building, optimizing, and packaging interactive games using the Unity engine and its core workflows.',
    },
    {
      id: '1fae0eb8-354d-4f3d-8338-7569dbd95372',
      name: 'Game Programming and Scripting',
      category: 'Hard Skill',
      description:
        'Able to write clean, maintainable gameplay systems, physics interactions, UI logic, and state management in C#.',
    },
    sharedProductResearch,
    {
      id: '2c5cc908-92e3-40c9-93f0-f8da594b8652',
      name: 'Project Management and Team Work',
      category: 'Soft Skill',
      description:
        'Understands Agile and Scrum methodologies and can support project planning, task management, team coordination, and leadership activities to ensure project objectives are achieved effectively.',
    },
    ...sharedSoftSkills,
  ],
};

const approvedScopes: ReadonlyMap<string, OfficialMetadata> = new Map([
  [`${BATCH_11_ID}:${WEB_PROGRAM_ID}`, webMetadata],
  [`${BATCH_11_ID}:${AI_PROGRAM_ID}`, aiMetadata],
  [`${BATCH_11_ID}:${GAME_PROGRAM_ID}`, gameMetadata],
]);

export function officialMetadata(batchId: string, programId: string) {
  return approvedScopes.get(`${batchId}:${programId}`);
}
