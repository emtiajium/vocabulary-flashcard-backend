import { DataSource, QueryFailedError, Repository } from 'typeorm';
import Vocabulary from '@/vocabulary/domains/Vocabulary';
import VocabularySearchRequest from '@/vocabulary/domains/VocabularySearchRequest';
import SearchResult from '@/common/domains/SearchResult';
import Sort, { SortDirection, SupportedSortFields } from '@/common/domains/Sort';
import VocabularySearchCoverage from '@/vocabulary/domains/VocabularySearchCoverage';
import { ConflictException, Injectable } from '@nestjs/common';
import VocabularySearchResponse from '@/vocabulary/domains/VocabularySearchResponse';

const isInLeitnerBox = /* sql */ `
    exists (
        select
            1
        from
            "LeitnerSystems" as "leitnerSystems"
        where
            "leitnerSystems"."vocabularyId" = vocabulary.id
            and "leitnerSystems"."userId" = $1
    )
`;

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
        const sortDirection = Sort.getDirection(SortDirection.DESC, sort);
        const offset = pageSize * (pageNumber - 1);
        const { vocabularyPredicate, definitionPredicate } = this.getSearchPredicates(vocabularySearchCoverage);

        const [{ results, total }]: SearchResult<VocabularySearchResponse>[] = await this.query(
            /* sql */ `
                with
                    matches as (
                        select
                            vocabulary.id,
                            vocabulary."${sortField}" as sort_value
                        from
                            "Vocabulary" as vocabulary
                        where
                            vocabulary."cohortId" = $2
                            and (
                                $5::text is null
                                or ${vocabularyPredicate}
                                or exists (
                                    select
                                        1
                                    from
                                        "Definition" as definition
                                    where
                                        definition."vocabularyId" = vocabulary.id
                                        and (${definitionPredicate})
                                )
                            )
                            ${this.getFilteringQuery(fetchNotHavingDefinitionOnly, fetchFlashcard)}
                    ),
                    page as (
                        select
                            id,
                            sort_value
                        from
                            matches
                        order by
                            sort_value ${sortDirection},
                            id
                        offset
                            $3
                        limit
                            $4
                    )
                select
                    array(
                        select
                            json_build_object(
                                'id',
                                vocabulary.id,
                                'word',
                                vocabulary.word,
                                'definitions',
                                coalesce(
                                    (
                                        select
                                            json_agg(
                                                json_build_object(
                                                    'id',
                                                    definition.id,
                                                    'meaning',
                                                    definition.meaning
                                                )
                                                order by
                                                    definition."createdAt"
                                            )
                                        from
                                            "Definition" as definition
                                        where
                                            definition."vocabularyId" = vocabulary.id
                                            and (
                                                $5::text is null
                                                or ${vocabularyPredicate}
                                                or ${definitionPredicate}
                                            )
                                    ),
                                    '[]'
                                ),
                                'isInLeitnerBox',
                                ${isInLeitnerBox}
                            )
                        from
                            page
                            join "Vocabulary" as vocabulary on vocabulary.id = page.id
                        order by
                            page.sort_value ${sortDirection},
                            page.id
                    ) as results,
                    count(*)::integer as total
                from
                    matches;
            `,
            [userId, cohortId, offset, pageSize, searchKeyword?.trim() || null],
        );

        return new SearchResult(results, total);
    }

    private getSearchPredicates(coverage: VocabularySearchCoverage = { word: true } as VocabularySearchCoverage): {
        vocabularyPredicate: string;
        definitionPredicate: string;
    } {
        const matchesKeyword = (column: string): string =>
            `(${column} ILIKE '%' || $5 || '%' or to_tsvector(coalesce(${column}, '')) @@ plainto_tsquery($5))`;

        const buildPredicate = (columns: Partial<Record<keyof VocabularySearchCoverage, string>>): string =>
            Object.entries(columns)
                .filter(([field]) => coverage[field as keyof VocabularySearchCoverage])
                .map(([, column]) => matchesKeyword(column))
                .join(' or ') || 'false';

        return {
            vocabularyPredicate: buildPredicate({
                word: 'vocabulary.word',
                linkerWords: 'vocabulary."linkerWords"::text',
                genericNotes: 'vocabulary."genericNotes"::text',
            }),
            definitionPredicate: buildPredicate({
                meaning: 'definition.meaning',
                examples: 'definition.examples::text',
                notes: 'definition.notes::text',
            }),
        };
    }

    private getFilteringQuery(fetchNotHavingDefinitionOnly: boolean, fetchFlashcard: boolean): string {
        const hasDefinition = /* sql */ `
            exists (
                select
                    1
                from
                    "Definition" as definition
                where
                    definition."vocabularyId" = vocabulary.id
            )
        `;

        return `
            ${fetchNotHavingDefinitionOnly ? `and not ${hasDefinition}` : ''}
            ${fetchFlashcard || fetchFlashcard === undefined ? '' : `and not ${isInLeitnerBox}`}
        `;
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
