import { INestApplication } from '@nestjs/common';
import { kickOff } from '@/bootstrap';
import AppModule from '@/AppModule';
import SupertestResponse, { SupertestErrorResponse } from '@test/util/supertest-util';
import request from 'supertest';
import * as uuid from 'uuid';
import getAppAPIPrefix from '@test/util/service-util';
import Cohort from '@/user/domains/Cohort';
import { createCohort, removeCohortsWithRelationsByIds } from '@test/util/cohort-util';
import { createVocabulary, getVocabularyWithDefinitions } from '@test/util/vocabulary-util';
import User from '@/user/domains/User';
import { createApiRequester, createUser, generateUsername } from '@test/util/user-util';
import generateJwToken from '@test/util/auth-util';
import { createItem, removeLeitnerBoxItems } from '@test/util/leitner-systems-util';
import LeitnerBoxType from '@/vocabulary/domains/LeitnerBoxType';
import SearchResult from '@/common/domains/SearchResult';
import { SortDirection, SupportedSortFields } from '@/common/domains/Sort';
import VocabularySearchRequest from '@/vocabulary/domains/VocabularySearchRequest';
import Definition from '@/vocabulary/domains/Definition';
import VocabularySearchResponse from '@/vocabulary/domains/VocabularySearchResponse';
import DataSource from '@/common/persistence/TypeormConfig';

describe('POST /v1/vocabularies/search', () => {
    let app: INestApplication;

    let requester: User;

    let secondUser: User;

    let cohort: Cohort;

    beforeAll(async () => {
        app = await kickOff(AppModule);
        await DataSource.initialize();
        requester = await createApiRequester();
        secondUser = await createUser({
            username: generateUsername(),
            firstname: 'Friend',
        } as User);
        cohort = await createCohort({
            name: `Cohort _ ${uuid.v4()}`,
            usernames: [requester.username, secondUser.username],
        } as Cohort);
    });

    afterAll(async () => {
        await removeCohortsWithRelationsByIds([cohort.id]);
        await app.close();
        await DataSource.destroy();
    });

    async function makeApiRequest(
        user: User = requester,
        payload: VocabularySearchRequest = { pagination: { pageSize: 5, pageNumber: 1 } } as VocabularySearchRequest,
    ): Promise<SupertestResponse<SearchResult<VocabularySearchResponse>>> {
        const { status, body } = await request(app.getHttpServer())
            .post(`${getAppAPIPrefix()}/v1/vocabularies/search`)
            .set('Cookie', [`__Host-fc_access=${generateJwToken(user)};`])
            .send(payload);
        return {
            status,
            body,
        };
    }

    describe('Pagination', () => {
        let paginationRequester: User;
        let paginationCohort: Cohort;
        const vocabularyIds: string[] = [];

        beforeAll(async () => {
            paginationRequester = await createApiRequester();
            paginationCohort = await createCohort({
                name: `Pagination ${uuid.v4()}`,
                usernames: [paginationRequester.username],
            } as Cohort);

            for (let index = 0; index < 34; index++) {
                const vocabulary = getVocabularyWithDefinitions();
                vocabulary.word = `Pagination word ${String(index).padStart(2, '0')}`;
                const { id } = await createVocabulary(vocabulary, paginationCohort.id);
                vocabularyIds.push(id);
            }
        });

        afterAll(async () => {
            if (paginationCohort) {
                await removeCohortsWithRelationsByIds([paginationCohort.id]);
            }
        });

        it('returns all 34 vocabularies across four pages and keeps the total on the empty fifth page', async () => {
            const returnedIds: string[] = [];

            for (const [index, pageLength] of [10, 10, 10, 4, 0].entries()) {
                const { status, body } = await makeApiRequest(paginationRequester, {
                    pagination: { pageSize: 10, pageNumber: index + 1 },
                    sort: { field: SupportedSortFields.word, direction: SortDirection.ASC },
                });

                expect(status).toBe(200);
                const { results, total } = body as SearchResult<VocabularySearchResponse>;
                expect(results).toHaveLength(pageLength);
                expect(total).toBe(34);
                returnedIds.push(...results.map(({ id }) => id));
            }

            expect(returnedIds).toEqual(vocabularyIds);
        });

        it('counts only matching vocabularies when the filtered page is empty', async () => {
            const { status, body } = await makeApiRequest(paginationRequester, {
                pagination: { pageSize: 10, pageNumber: 2 },
                searchKeyword: 'Pagination word 00',
            });

            expect(status).toBe(200);
            expect(body).toEqual({ results: [], total: 1 });
        });

        it('returns a total of zero when no vocabulary matches', async () => {
            const { status, body } = await makeApiRequest(paginationRequester, {
                pagination: { pageSize: 10, pageNumber: 1 },
                searchKeyword: 'No matching vocabulary',
            });

            expect(status).toBe(200);
            expect(body).toEqual({ results: [], total: 0 });
        });
    });

    describe('Projection', () => {
        it('SHOULD return 200 OK WITH particular columns only', async () => {
            // Act
            const { status, body } = await makeApiRequest();

            // Assert
            expect(status).toBe(200);
            (body as SearchResult<VocabularySearchResponse>).results.forEach((vocabulary) => {
                expect(vocabulary).toStrictEqual({
                    id: expect.any(String),
                    word: expect.any(String),
                    isInLeitnerBox: expect.any(Boolean),
                    definitions: expect.any(Definition),
                });
                vocabulary.definitions.forEach((definition) => {
                    expect(definition).toStrictEqual({
                        id: expect.any(String),
                        meaning: expect.any(String),
                    });
                });
            });
        });
    });

    describe('Leitner Box', () => {
        it('SHOULD return 200 OK with "isInLeitnerBox"', async () => {
            const vocabulary = await createVocabulary(getVocabularyWithDefinitions(), cohort.id);
            // leitner item from the first user
            await createItem(requester.id, vocabulary.id, LeitnerBoxType.BOX_1);

            // request for the first user
            const { status, body } = await makeApiRequest();
            expect(status).toBe(200);
            const { results } = body as SearchResult<VocabularySearchResponse>;
            const foundVocabulary = results.find((result) => result.id === vocabulary.id);
            expect(foundVocabulary.isInLeitnerBox).toBe(true);

            // request for the second user
            const { status: status2, body: body2 } = await makeApiRequest(secondUser);
            expect(status2).toBe(200);
            const { results: results2 } = body2 as SearchResult<VocabularySearchResponse>;
            const foundVocabulary2 = results2.find((result) => result.id === vocabulary.id);
            expect(foundVocabulary2.isInLeitnerBox).toBe(false);

            await removeLeitnerBoxItems(requester.id);
        });
    });

    describe('Fetch Not Having Definition Only', () => {
        it('SHOULD return 200 OK WITH only empty definition WHEN fetchNotHavingDefinitionOnly is true', async () => {
            // Arrange
            const word = `ROG_${Date.now()}`;
            const vocabulary = await createVocabulary(
                {
                    ...getVocabularyWithDefinitions(),
                    word,
                    definitions: [],
                    isDraft: true,
                },
                cohort.id,
            );

            // Act
            const { status, body } = await makeApiRequest(requester, {
                pagination: { pageSize: 5, pageNumber: 1 },
                searchKeyword: word,
                fetchNotHavingDefinitionOnly: true,
            });

            // Assert
            expect(status).toBe(200);
            const { results } = body as SearchResult<VocabularySearchResponse>;
            expect(results).toHaveLength(1);
            expect(results[0].id).toBe(vocabulary.id);
            expect(results[0].word).toBe(word);
            expect(results[0].definitions).toHaveLength(0);
        });

        it('SHOULD return 200 OK WITH vocabularies indifferent to the empty definition WHEN fetchNotHavingDefinitionOnly is false', async () => {
            // Arrange
            const vocabularyIds: string[] = [];
            let vocabulary = await createVocabulary(
                {
                    ...getVocabularyWithDefinitions(),
                    word: `ROG_${Date.now()}`,
                    definitions: [],
                    isDraft: true,
                },
                cohort.id,
            );
            vocabularyIds.push(vocabulary.id);

            vocabulary = await createVocabulary(
                {
                    ...getVocabularyWithDefinitions(),
                    word: `ROG_${Date.now()}`,
                },
                cohort.id,
            );
            vocabularyIds.push(vocabulary.id);

            // Act
            const { status, body } = await makeApiRequest(requester, {
                pagination: { pageSize: 5, pageNumber: 1 },
                searchKeyword: 'ROG',
                fetchNotHavingDefinitionOnly: false,
                sort: {
                    direction: SortDirection.DESC,
                    field: SupportedSortFields.createdAt,
                },
            });

            // Assert
            expect(status).toBe(200);
            const { results } = body as SearchResult<VocabularySearchResponse>;
            expect(results.length).toBeGreaterThanOrEqual(2);
            vocabularyIds.forEach((vocabularyId) => {
                expect(results.some(({ id }) => vocabularyId === id)).toBe(true);
            });
        });

        it('SHOULD return 200 OK WITH vocabularies indifferent to the empty definition WHEN fetchNotHavingDefinitionOnly is undefined', async () => {
            // Arrange
            const vocabularyIds: string[] = [];
            let vocabulary = await createVocabulary(
                {
                    ...getVocabularyWithDefinitions(),
                    word: `ROG_${Date.now()}`,
                    definitions: [],
                    isDraft: true,
                },
                cohort.id,
            );
            vocabularyIds.push(vocabulary.id);

            vocabulary = await createVocabulary(
                {
                    ...getVocabularyWithDefinitions(),
                    word: `ROG_${Date.now()}`,
                },
                cohort.id,
            );
            vocabularyIds.push(vocabulary.id);

            // Act
            const { status, body } = await makeApiRequest(requester, {
                pagination: { pageSize: 5, pageNumber: 1 },
                searchKeyword: 'ROG',
                sort: {
                    direction: SortDirection.DESC,
                    field: SupportedSortFields.createdAt,
                },
            });

            // Assert
            expect(status).toBe(200);
            const { results } = body as SearchResult<VocabularySearchResponse>;
            expect(results.length).toBeGreaterThanOrEqual(2);
            vocabularyIds.forEach((vocabularyId) => {
                expect(results.some(({ id }) => vocabularyId === id)).toBe(true);
            });
        });
    });

    describe('Fetch Flashcard', () => {
        it('SHOULD return 200 OK WITH flashcards along with other vocabs WHEN fetchFlashcard is true', async () => {
            // Arrange
            const vocabularyIds: string[] = [];
            const suffix = `${Date.now()}`;
            const vocabulary = await createVocabulary(
                {
                    ...getVocabularyWithDefinitions(),
                    word: `ROG_${suffix}`,
                },
                cohort.id,
            );
            vocabularyIds.push(vocabulary.id);
            await createItem(requester.id, vocabulary.id, LeitnerBoxType.BOX_1);
            const secondVocabulary = await createVocabulary(
                {
                    ...getVocabularyWithDefinitions(),
                    word: `ASUS_${suffix}`,
                },
                cohort.id,
            );
            vocabularyIds.push(secondVocabulary.id);

            // Act
            const { status, body } = await makeApiRequest(requester, {
                pagination: { pageSize: 5, pageNumber: 1 },
                searchKeyword: suffix,
                fetchFlashcard: true,
            });

            // Assert
            expect(status).toBe(200);
            const { results } = body as SearchResult<VocabularySearchResponse>;
            expect(results.length).toBeGreaterThanOrEqual(2);
            vocabularyIds.forEach((vocabularyId) => {
                expect(results.some(({ id }) => vocabularyId === id)).toBe(true);
            });

            // Post Assert
            await removeLeitnerBoxItems(requester.id);
        });

        it('SHOULD return 200 OK WITH flashcards along with other vocabs WHEN fetchFlashcard is undefined', async () => {
            // Arrange
            const vocabularyIds: string[] = [];
            let vocabulary = await createVocabulary(
                {
                    ...getVocabularyWithDefinitions(),
                    word: `ROG_${Date.now()}`,
                },
                cohort.id,
            );
            await createItem(requester.id, vocabulary.id, LeitnerBoxType.BOX_1);
            vocabularyIds.push(vocabulary.id);

            vocabulary = await createVocabulary(
                {
                    ...getVocabularyWithDefinitions(),
                    word: `ROG_${Date.now()}`,
                },
                cohort.id,
            );
            vocabularyIds.push(vocabulary.id);

            // Act
            const { status, body } = await makeApiRequest(requester, {
                pagination: { pageSize: 5, pageNumber: 1 },
                searchKeyword: 'ROG',
                sort: {
                    direction: SortDirection.DESC,
                    field: SupportedSortFields.createdAt,
                },
            });

            // Assert
            expect(status).toBe(200);
            const { results } = body as SearchResult<VocabularySearchResponse>;
            expect(results.length).toBeGreaterThanOrEqual(2);
            vocabularyIds.forEach((vocabularyId) => {
                expect(results.some(({ id }) => vocabularyId === id)).toBe(true);
            });

            // Post Assert
            await removeLeitnerBoxItems(requester.id);
        });

        it('SHOULD return 200 OK WITHOUT flashcards WHEN fetchFlashcard is false', async () => {
            // Arrange
            const suffix = `${Date.now()}`;
            let vocabulary = await createVocabulary(
                {
                    ...getVocabularyWithDefinitions(),
                    word: `ROG_${suffix}`,
                },
                cohort.id,
            );
            await createItem(requester.id, vocabulary.id, LeitnerBoxType.BOX_1);

            vocabulary = await createVocabulary(
                {
                    ...getVocabularyWithDefinitions(),
                    word: `ASUS_${suffix}`,
                },
                cohort.id,
            );

            // Act
            const { status, body } = await makeApiRequest(requester, {
                pagination: { pageSize: 5, pageNumber: 1 },
                searchKeyword: suffix,
                fetchFlashcard: false,
                sort: {
                    direction: SortDirection.DESC,
                    field: SupportedSortFields.createdAt,
                },
            });

            // Assert
            expect(status).toBe(200);
            const { results } = body as SearchResult<VocabularySearchResponse>;
            expect(results.length).toBe(1);
            expect(results[0].id).toBe(vocabulary.id);
            expect(results[0].word).toBe(vocabulary.word);

            // Post Assert
            await removeLeitnerBoxItems(requester.id);
        });
    });

    describe('fetchNotHavingDefinitionOnly + fetchFlashcard', () => {
        test('WHEN fetchNotHavingDefinitionOnly is false AND fetchFlashcard is false', async () => {
            // Arrange
            const suffix = `${Date.now()}`;
            const word = `ROG_${suffix}`;
            const vocabulary = await createVocabulary(
                {
                    ...getVocabularyWithDefinitions(),
                    word,
                },
                cohort.id,
            );

            // Act
            const { status, body } = await makeApiRequest(requester, {
                pagination: { pageSize: 5, pageNumber: 1 },
                searchKeyword: suffix,
                fetchNotHavingDefinitionOnly: false,
                fetchFlashcard: false,
            });

            // Assert
            expect(status).toBe(200);
            const { results } = body as SearchResult<VocabularySearchResponse>;
            expect(results).toHaveLength(1);
            expect(results[0].id).toBe(vocabulary.id);
        });

        test('WHEN fetchNotHavingDefinitionOnly is false AND fetchFlashcard is true', async () => {
            // Arrange
            const suffix = `${Date.now()}`;
            const word = `ROG_${suffix}`;
            const vocabulary = await createVocabulary(
                {
                    ...getVocabularyWithDefinitions(),
                    word,
                },
                cohort.id,
            );
            await createItem(requester.id, vocabulary.id, LeitnerBoxType.BOX_1);

            // Act
            const { status, body } = await makeApiRequest(requester, {
                pagination: { pageSize: 5, pageNumber: 1 },
                searchKeyword: suffix,
                fetchNotHavingDefinitionOnly: false,
                fetchFlashcard: true,
            });

            // Assert
            expect(status).toBe(200);
            const { results } = body as SearchResult<VocabularySearchResponse>;
            expect(results).toHaveLength(1);
            expect(results[0].id).toBe(vocabulary.id);
        });

        test('WHEN fetchNotHavingDefinitionOnly is true AND fetchFlashcard is false', async () => {
            // Arrange
            const suffix = `${Date.now()}`;
            const word = `ROG_${suffix}`;
            const vocabulary = await createVocabulary(
                {
                    ...getVocabularyWithDefinitions(),
                    word,
                    definitions: [],
                    isDraft: true,
                },
                cohort.id,
            );

            // Act
            const { status, body } = await makeApiRequest(requester, {
                pagination: { pageSize: 5, pageNumber: 1 },
                searchKeyword: suffix,
                fetchNotHavingDefinitionOnly: true,
                fetchFlashcard: false,
            });

            // Assert
            expect(status).toBe(200);
            const { results } = body as SearchResult<VocabularySearchResponse>;
            expect(results).toHaveLength(1);
            expect(results[0].id).toBe(vocabulary.id);
        });

        test('WHEN fetchNotHavingDefinitionOnly is true AND fetchFlashcard is true', async () => {
            // Arrange
            const suffix = `${Date.now()}`;
            const word = `ROG_${suffix}`;
            const vocabulary = await createVocabulary(
                {
                    ...getVocabularyWithDefinitions(),
                    word,
                    definitions: [],
                    isDraft: true,
                },
                cohort.id,
            );
            await createItem(requester.id, vocabulary.id, LeitnerBoxType.BOX_1);

            // Act
            const { status, body } = await makeApiRequest(requester, {
                pagination: { pageSize: 5, pageNumber: 1 },
                searchKeyword: suffix,
                fetchNotHavingDefinitionOnly: true,
                fetchFlashcard: true,
            });

            // Assert
            expect(status).toBe(200);
            const { results } = body as SearchResult<VocabularySearchResponse>;
            expect(results).toHaveLength(1);
            expect(results[0].id).toBe(vocabulary.id);
        });
    });

    describe('Searching', () => {
        it('SHOULD return 400 BAD REQUEST WHEN vocabularySearchCoverage.word is not defined', async () => {
            // Arrange
            const payload: VocabularySearchRequest = {
                pagination: { pageSize: 5, pageNumber: 1 },
                vocabularySearchCoverage: {
                    word: undefined,
                    linkerWords: false,
                    genericNotes: false,
                    meaning: false,
                    examples: false,
                    notes: false,
                },
            };

            // Act
            const { status, body } = await makeApiRequest(requester, payload);

            // Assert
            expect(status).toBe(400);
            expect(
                (body as SupertestErrorResponse).message.includes(
                    `vocabularySearchCoverage.word must be a boolean value`,
                ),
            ).toBe(true);
        });

        it('SHOULD return 200 OK WHEN searchKeyword is not defined', async () => {
            // Arrange
            const payload: VocabularySearchRequest = {
                pagination: { pageSize: 5, pageNumber: 1 },
                vocabularySearchCoverage: {
                    word: true,
                    linkerWords: false,
                    genericNotes: false,
                    meaning: false,
                    examples: false,
                    notes: false,
                },
            };

            await createVocabulary(getVocabularyWithDefinitions(), cohort.id);

            // Act
            const { status, body } = await makeApiRequest(requester, payload);

            // Assert
            expect(status).toBe(200);
            const response = body as SearchResult<VocabularySearchResponse>;
            expect(response.results).not.toHaveLength(0);
        });

        it('SHOULD return 200 OK WHEN vocabularySearchCoverage.word is true AND a word exist matching the search keyword', async () => {
            // Arrange
            const searchKeyword = `ROG_${Date.now()}`;

            const payload: VocabularySearchRequest = {
                searchKeyword,
                pagination: { pageSize: 5, pageNumber: 1 },
                vocabularySearchCoverage: {
                    word: true,
                    linkerWords: false,
                    genericNotes: false,
                    meaning: false,
                    examples: false,
                    notes: false,
                },
            };

            const vocabulary = await createVocabulary(
                {
                    ...getVocabularyWithDefinitions(),
                    word: searchKeyword,
                },
                cohort.id,
            );

            // Act
            const { status, body } = await makeApiRequest(requester, payload);

            // Assert
            expect(status).toBe(200);
            const response = body as SearchResult<VocabularySearchResponse>;
            expect(response.results).toHaveLength(1);
            expect(response.results[0].id).toBe(vocabulary.id);
        });

        it('SHOULD return 200 OK WHEN vocabularySearchCoverage.word is true AND a word exist matching the search keyword ignoring the trailing space', async () => {
            // Arrange
            const searchKeyword = `ROG_${Date.now()}`;

            const payload: VocabularySearchRequest = {
                searchKeyword: `${searchKeyword} `,
                pagination: { pageSize: 5, pageNumber: 1 },
                vocabularySearchCoverage: {
                    word: true,
                    linkerWords: false,
                    genericNotes: false,
                    meaning: false,
                    examples: false,
                    notes: false,
                },
            };

            const vocabulary = await createVocabulary(
                {
                    ...getVocabularyWithDefinitions(),
                    word: searchKeyword,
                },
                cohort.id,
            );

            // Act
            const { status, body } = await makeApiRequest(requester, payload);

            // Assert
            expect(status).toBe(200);
            const response = body as SearchResult<VocabularySearchResponse>;
            expect(response.results).toHaveLength(1);
            expect(response.results[0].id).toBe(vocabulary.id);
        });

        it('SHOULD return 200 OK WHEN the search keyword has more than one word', async () => {
            // Arrange
            // The phrase is in the word, but not as a contiguous substring, so only
            // the text-search half of the query can find it. `to_tsquery` used to be
            // fed the raw keyword, which makes any keyword with a space a Postgres
            // syntax error and the whole search a 500.
            const searchKeyword = `ROG_${Date.now()}`;

            const payload: VocabularySearchRequest = {
                searchKeyword: `${searchKeyword} rogue`,
                pagination: { pageSize: 5, pageNumber: 1 },
                vocabularySearchCoverage: {
                    word: true,
                    linkerWords: false,
                    genericNotes: false,
                    meaning: false,
                    examples: false,
                    notes: false,
                },
            };

            const vocabulary = await createVocabulary(
                {
                    ...getVocabularyWithDefinitions(),
                    word: `rogue ${searchKeyword}`,
                },
                cohort.id,
            );

            // Act
            const { status, body } = await makeApiRequest(requester, payload);

            // Assert
            expect(status).toBe(200);
            const response = body as SearchResult<VocabularySearchResponse>;
            expect(response.results).toHaveLength(1);
            expect(response.results[0].id).toBe(vocabulary.id);
        });

        it('SHOULD return 200 OK WHEN vocabularySearchCoverage.linkerWords is true AND a linker word exist matching the search keyword', async () => {
            // Arrange
            const searchKeyword = `ROG_${Date.now()}`;

            const payload: VocabularySearchRequest = {
                searchKeyword,
                pagination: { pageSize: 5, pageNumber: 1 },
                vocabularySearchCoverage: {
                    word: false,
                    linkerWords: true,
                    genericNotes: false,
                    meaning: false,
                    examples: false,
                    notes: false,
                },
            };

            const vocabulary = await createVocabulary(
                {
                    ...getVocabularyWithDefinitions(),
                    linkerWords: [searchKeyword],
                },
                cohort.id,
            );

            // Act
            const { status, body } = await makeApiRequest(requester, payload);

            // Assert
            expect(status).toBe(200);
            const response = body as SearchResult<VocabularySearchResponse>;
            expect(response.results).toHaveLength(1);
            expect(response.results[0].id).toBe(vocabulary.id);
        });

        it('SHOULD return 200 OK WHEN vocabularySearchCoverage.genericNotes is true AND a generic note exist matching the search keyword', async () => {
            // Arrange
            const searchKeyword = `ROG_${Date.now()}`;

            const payload: VocabularySearchRequest = {
                searchKeyword,
                pagination: { pageSize: 5, pageNumber: 1 },
                vocabularySearchCoverage: {
                    word: false,
                    linkerWords: false,
                    genericNotes: true,
                    meaning: false,
                    examples: false,
                    notes: false,
                },
            };

            const vocabulary = await createVocabulary(
                {
                    ...getVocabularyWithDefinitions(),
                    genericNotes: [searchKeyword],
                },
                cohort.id,
            );

            // Act
            const { status, body } = await makeApiRequest(requester, payload);

            // Assert
            expect(status).toBe(200);
            const response = body as SearchResult<VocabularySearchResponse>;
            expect(response.results).toHaveLength(1);
            expect(response.results[0].id).toBe(vocabulary.id);
        });

        it('SHOULD return 200 OK WHEN vocabularySearchCoverage.meaning is true AND a meaning exist matching the search keyword', async () => {
            // Arrange
            const searchKeyword = `ROG_${Date.now()}`;

            const payload: VocabularySearchRequest = {
                searchKeyword,
                pagination: { pageSize: 5, pageNumber: 1 },
                vocabularySearchCoverage: {
                    word: false,
                    linkerWords: false,
                    genericNotes: false,
                    meaning: true,
                    examples: false,
                    notes: false,
                },
            };

            const baseVocabulary = getVocabularyWithDefinitions();
            const secondMatchingDefinitionId = uuid.v4();
            const vocabulary = await createVocabulary(
                {
                    ...baseVocabulary,
                    definitions: [
                        {
                            ...baseVocabulary.definitions[0],
                            meaning: searchKeyword,
                        },
                        {
                            ...baseVocabulary.definitions[0],
                            id: secondMatchingDefinitionId,
                            meaning: `Another ${searchKeyword}`,
                        },
                        {
                            ...baseVocabulary.definitions[0],
                            id: uuid.v4(),
                            meaning: 'Unrelated definition',
                        },
                    ],
                },
                cohort.id,
            );

            // Act
            const { status, body } = await makeApiRequest(requester, payload);

            // Assert
            expect(status).toBe(200);
            const response = body as SearchResult<VocabularySearchResponse>;
            expect(response.results).toHaveLength(1);
            expect(response.total).toBe(1);
            expect(response.results[0].id).toBe(vocabulary.id);
            expect(response.results[0].definitions.map(({ id }) => id).sort()).toEqual(
                [baseVocabulary.definitions[0].id, secondMatchingDefinitionId].sort(),
            );
        });

        it('SHOULD return 200 OK WHEN vocabularySearchCoverage.examples is true AND an example exist matching the search keyword', async () => {
            // Arrange
            const searchKeyword = `ROG_${Date.now()}`;

            const payload: VocabularySearchRequest = {
                searchKeyword,
                pagination: { pageSize: 5, pageNumber: 1 },
                vocabularySearchCoverage: {
                    word: false,
                    linkerWords: false,
                    genericNotes: false,
                    meaning: false,
                    examples: true,
                    notes: false,
                },
            };

            const baseVocabulary = getVocabularyWithDefinitions();
            const vocabulary = await createVocabulary(
                {
                    ...baseVocabulary,
                    definitions: [
                        {
                            ...baseVocabulary.definitions[0],
                            examples: [searchKeyword],
                        },
                    ],
                },
                cohort.id,
            );

            // Act
            const { status, body } = await makeApiRequest(requester, payload);

            // Assert
            expect(status).toBe(200);
            const response = body as SearchResult<VocabularySearchResponse>;
            expect(response.results).toHaveLength(1);
            expect(response.results[0].id).toBe(vocabulary.id);
        });

        it('SHOULD return 200 OK WHEN vocabularySearchCoverage.notes is true AND a notes exist matching the search keyword', async () => {
            // Arrange
            const searchKeyword = `ROG_${Date.now()}`;

            const payload: VocabularySearchRequest = {
                searchKeyword,
                pagination: { pageSize: 5, pageNumber: 1 },
                vocabularySearchCoverage: {
                    word: false,
                    linkerWords: false,
                    genericNotes: false,
                    meaning: false,
                    examples: false,
                    notes: true,
                },
            };

            const baseVocabulary = getVocabularyWithDefinitions();
            const vocabulary = await createVocabulary(
                {
                    ...baseVocabulary,
                    definitions: [
                        {
                            ...baseVocabulary.definitions[0],
                            notes: [searchKeyword],
                        },
                    ],
                },
                cohort.id,
            );

            // Act
            const { status, body } = await makeApiRequest(requester, payload);

            // Assert
            expect(status).toBe(200);
            const response = body as SearchResult<VocabularySearchResponse>;
            expect(response.results).toHaveLength(1);
            expect(response.results[0].id).toBe(vocabulary.id);
        });

        it('SHOULD return 200 OK WHEN all properties of vocabularySearchCoverage is true AND a vocab exist matching the search keyword', async () => {
            // Arrange
            const searchKeyword = `ROG_${Date.now()}`;

            const payload: VocabularySearchRequest = {
                searchKeyword,
                pagination: { pageSize: 5, pageNumber: 1 },
                vocabularySearchCoverage: {
                    word: true,
                    linkerWords: true,
                    genericNotes: true,
                    meaning: true,
                    examples: true,
                    notes: true,
                },
            };

            const vocabulary = await createVocabulary(
                {
                    ...getVocabularyWithDefinitions(),
                    word: searchKeyword,
                },
                cohort.id,
            );

            // Act
            const { status, body } = await makeApiRequest(requester, payload);

            // Assert
            expect(status).toBe(200);
            const response = body as SearchResult<VocabularySearchResponse>;
            expect(response.results).toHaveLength(1);
            expect(response.results[0].id).toBe(vocabulary.id);
        });
    });
});
