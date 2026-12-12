import { DataSource, QueryFailedError, Repository } from 'typeorm';
import Vocabulary from '@/vocabulary/domains/Vocabulary';
import VocabularySearchRequest from '@/vocabulary/domains/VocabularySearchRequest';
import SearchResult from '@/common/domains/SearchResult';
import Sort, { SortDirection, SupportedSortFields } from '@/common/domains/Sort';
import VocabularySearchCoverage from '@/vocabulary/domains/VocabularySearchCoverage';
import { ConflictException, Injectable } from '@nestjs/common';
import VocabularySearchResponse from '@/vocabulary/domains/VocabularySearchResponse';

@Injectable()
export default class VocabularyRepository extends Repository<Vocabulary> {
    constructor(private dataSource: DataSource) {
        super(Vocabulary, dataSource.createEntityManager());
    }

    // eslint-disable-next-line complexity
    async insertOrUpdate(vocabulary: Vocabulary): Promise<Vocabulary> {
        try {
            return await this.save(vocabulary);
        } catch (error) {
            if (error instanceof QueryFailedError && error.driverError?.constraint === 'UQ_Vocabulary_word_cohortId') {
                throw new ConflictException(`"${vocabulary.word}" already exists. Please update it.`);
            }
            throw error;
        }
    }

    async removeVocabularyById(id: string): Promise<void> {
        await this.delete({ id });
    }

    async removeVocabulariesByCohortId(cohortId: string): Promise<void> {
        await this.delete({ cohortId });
    }

    async findVocabularies(
        userId: string,
        cohortId: string,
        vocabularySearchRequest: VocabularySearchRequest,
    ): Promise<SearchResult<VocabularySearchResponse>> {
        const {
            pagination: { pageSize, pageNumber },
            sort,
            searchKeyword,
            vocabularySearchCoverage,
            fetchNotHavingDefinitionOnly,
            fetchFlashcard,
        } = vocabularySearchRequest;

        const sortField = Sort.getField(SupportedSortFields.updatedAt, sort);

        const offset = pageSize * (pageNumber - 1);

        const searchKeywordParameterPosition = 5;

        const [{ results, total }]: SearchResult<VocabularySearchResponse>[] = await this.query(
            /* sql */ `
                with
                    matches as (
                        select
                            vocabulary.id,
                            vocabulary.word,
                            vocabulary."${sortField}" as sort_value,
                            coalesce(
                                json_agg(
                                    json_build_object(
                                        'id',
                                        definition.id,
                                        'meaning',
                                        definition.meaning
                                    )
                                    order by
                                        definition."createdAt"
                                ) filter (
                                    where
                                        definition.id is not null
                                ),
                                '[]'
                            ) as definitions,
                            count("leitnerSystems"."userId")::integer::boolean as "isInLeitnerBox"
                        from
                            "Vocabulary" as vocabulary
                            left join "Definition" as definition on vocabulary.id = definition."vocabularyId"
                            left join "LeitnerSystems" as "leitnerSystems" on vocabulary.id = "leitnerSystems"."vocabularyId"
                            and "leitnerSystems"."userId" = $1
                        where
                            vocabulary."cohortId" = $2 ${this.getSearchQuery(
                                searchKeyword || '',
                                vocabularySearchCoverage,
                                searchKeywordParameterPosition,
                            )} ${this.getFilteringQuery(fetchNotHavingDefinitionOnly, fetchFlashcard)}
                        group by
                            vocabulary.id,
                            vocabulary."${sortField}"
                    )
                select
                    array(
                        select
                            json_build_object(
                                'id',
                                id,
                                'word',
                                word,
                                'definitions',
                                definitions,
                                'isInLeitnerBox',
                                "isInLeitnerBox"
                            )
                        from
                            matches
                        order by
                            sort_value ${Sort.getDirection(SortDirection.DESC, sort)}
                        offset
                            $3
                        limit
                            $4
                    ) as results,
                    count(*)::integer as total
                from
                    matches;
            `,
            searchKeyword
                ? [userId, cohortId, offset, pageSize, searchKeyword.trim()]
                : [userId, cohortId, offset, pageSize],
        );

        return new SearchResult(results, total);
    }

    private getSearchQuery(
        searchKeyword: string,
        vocabularySearchCoverage: VocabularySearchCoverage = { word: true } as VocabularySearchCoverage,
        queryParameterPosition: number,
    ): string {
        if (searchKeyword.trim().length === 0) {
            return ``;
        }

        const searchBuilder: Record<string, string> = {
            word: `(vocabulary.word ILIKE '%' || $${queryParameterPosition} || '%' or to_tsvector(coalesce(vocabulary.word, '')) @@ plainto_tsquery($${queryParameterPosition}))`,
            linkerWords: `(vocabulary."linkerWords"::TEXT ILIKE '%' || $${queryParameterPosition} || '%' or to_tsvector(coalesce(vocabulary."linkerWords"::TEXT, '')) @@ plainto_tsquery($${queryParameterPosition}))`,
            genericNotes: `(vocabulary."genericNotes"::TEXT ILIKE '%' || $${queryParameterPosition} || '%' or to_tsvector(coalesce(vocabulary."genericNotes"::TEXT, '')) @@ plainto_tsquery($${queryParameterPosition}))`,
            meaning: `(definition.meaning ILIKE '%' || $${queryParameterPosition} || '%' or to_tsvector(coalesce(definition.meaning, '')) @@ plainto_tsquery($${queryParameterPosition}))`,
            examples: `(definition.examples::TEXT ILIKE '%' || $${queryParameterPosition} || '%' or to_tsvector(coalesce(definition.examples::TEXT, '')) @@ plainto_tsquery($${queryParameterPosition}))`,
            notes: `(definition.notes::TEXT ILIKE '%' || $${queryParameterPosition} || '%' or to_tsvector(coalesce(definition.notes::TEXT, '')) @@ plainto_tsquery($${queryParameterPosition}))`,
        };

        (Object.keys(searchBuilder) as (keyof VocabularySearchCoverage)[]).forEach((key) => {
            if (!vocabularySearchCoverage[key]) {
                delete searchBuilder[key];
            }
        });

        return `AND (${Object.values(searchBuilder).join(' OR ')})`;
    }

    private getFilteringQuery(fetchNotHavingDefinitionOnly: boolean, fetchFlashcard: boolean): string {
        return `${fetchNotHavingDefinitionOnly ? `AND definition IS NULL` : ''}
        ${fetchFlashcard || fetchFlashcard === undefined ? `` : `AND "leitnerSystems"."userId" IS NULL`}`;
    }

    async findVocabularyById(id: string, userId: string): Promise<Vocabulary> {
        const results = await this.query(
            /* sql */ `
                select
                    vocabulary.id,
                    vocabulary."cohortId",
                    vocabulary.word,
                    vocabulary."genericNotes",
                    vocabulary."genericExternalLinks",
                    vocabulary."linkerWords",
                    vocabulary."isDraft",
                    coalesce(
                        json_agg(
                            json_build_object(
                                'id',
                                definition.id,
                                'vocabularyId',
                                definition."vocabularyId",
                                'meaning',
                                definition.meaning,
                                'examples',
                                definition.examples,
                                'notes',
                                definition.notes,
                                'externalLinks',
                                definition."externalLinks"
                            )
                        ) filter (
                            where
                                definition.id is not null
                        ),
                        '[]'
                    ) as definitions,
                    case
                        when exists (
                            select
                                "leitnerSystems".id
                            from
                                "LeitnerSystems" as "leitnerSystems"
                            where
                                "leitnerSystems"."vocabularyId" = $1
                                and "leitnerSystems"."userId" = $2
                        ) then true
                        else false
                    end as "isInLeitnerBox"
                from
                    "Vocabulary" as vocabulary
                    left join (
                        select
                            *
                        from
                            "Definition"
                        where
                            "vocabularyId" = $1
                        order by
                            "createdAt" asc
                    ) as definition on vocabulary.id = definition."vocabularyId"
                where
                    vocabulary.id = $1
                group by
                    vocabulary.id;
            `,
            [id, userId],
        );

        return results[0];
    }

    async getSingleVocabularyByCohortId(cohortId: string): Promise<Vocabulary> {
        const queryResult = await this.query(
            /* sql */ `
                select
                    *
                from
                    "Vocabulary"
                where
                    "cohortId" = $1
                limit
                    1;
            `,
            [cohortId],
        );
        return queryResult[0];
    }

    async isVocabularyExist(id: string, cohortId: string): Promise<boolean> {
        const vocabulary = await this.query(
            /* sql */ `
                select
                    exists (
                        select
                            id
                        from
                            "Vocabulary"
                        where
                            id = $1
                            and "cohortId" = $2
                    ) as existence;
            `,
            [id, cohortId],
        );
        return vocabulary[0].existence;
    }

    async getPartialForRemoval(id: string): Promise<Pick<Vocabulary, 'cohortId' | 'isInLeitnerBox'>> {
        const queryResult = await this.query(
            /* sql */ `
                select
                    vocabulary."cohortId",
                    case
                        when exists (
                            select
                                "leitnerSystems".id
                            from
                                "LeitnerSystems" as "leitnerSystems"
                            where
                                "leitnerSystems"."vocabularyId" = $1
                        ) then true
                        else false
                    end as "isInLeitnerBox"
                from
                    "Vocabulary" as vocabulary
                where
                    vocabulary.id = $1;
            `,
            [id],
        );

        return queryResult[0];
    }

    assertExistenceByWord(id: string, word: string, cohortId: string): Promise<Partial<Vocabulary> | null> {
        return this.createQueryBuilder('vocabulary')
            .where(`LOWER(vocabulary.word) = :word`, { word: word.toLowerCase().trim() })
            .andWhere(`vocabulary.cohortId = :cohortId`, { cohortId })
            .andWhere(`vocabulary.id != :id`, { id })
            .select(['vocabulary.id', 'vocabulary.word'])
            .getOne();
    }

    async getIdByWord(word: string, cohortId: string): Promise<string | undefined> {
        const vocabulary = await this.createQueryBuilder('vocabulary')
            .where(`LOWER(vocabulary.word) = :word`, { word: word.toLowerCase().trim() })
            .andWhere(`vocabulary.cohortId = :cohortId`, { cohortId })
            .select(['vocabulary.id'])
            .getOne();
        return vocabulary?.id;
    }

    getLinkerWordsByWords(words: string[], cohortId: string): Promise<Pick<Vocabulary, 'id' | 'linkerWords'>[]> {
        return this.createQueryBuilder('vocabulary')
            .where(`LOWER(vocabulary.word) IN (:...words)`, { words: words.map((word) => word.toLowerCase().trim()) })
            .andWhere(`vocabulary.cohortId = :cohortId`, { cohortId })
            .select(['vocabulary.id', 'vocabulary.linkerWords'])
            .getMany();
    }

    async getIdsByCohortId(cohortId: string): Promise<string[]> {
        const vocabularies = await this.createQueryBuilder('vocabulary')
            .where(`vocabulary.cohortId = :cohortId`, { cohortId })
            .select(['vocabulary.id'])
            .getMany();

        return vocabularies.map((vocabulary) => vocabulary.id);
    }

    async updateCohortId(id: string, cohortId: string): Promise<void> {
        await this.update(id, { cohortId }).catch((error) => {
            if (error.constraint === 'UQ_Vocabulary_word_cohortId') {
                const word = error.detail.split(`, ${cohortId}`)[0].split(`Key (word, "cohortId")=(`)[1];
                throw new ConflictException({
                    word,
                    name: `WordConflict`,
                    message: `"${word}" already exists.`,
                });
            }
            throw error;
        });
    }

    async updateWord(id: string, word: string): Promise<void> {
        await this.update(id, { word });
    }

    async updateLinkerWords(id: string, linkerWords: string[]): Promise<void> {
        await this.update(id, { linkerWords });
    }
}
