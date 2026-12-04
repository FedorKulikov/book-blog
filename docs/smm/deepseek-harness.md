# DeepSeek Harness: подключение маркетингового Skill

**Назначение:** подключить проектный Skill для органического развития «Хлеба и букв».  
**Дата спецификации:** 4 декабря 2026 года.

## 1. Что добавлено в репозиторий

Основной Skill находится здесь:

- .dsh/skills/book-blog-marketing/SKILL.md
- .dsh/skills/book-blog-marketing/references/project-and-audience.md
- .dsh/skills/book-blog-marketing/references/channel-playbook.md
- .dsh/skills/book-blog-marketing/references/measurement-and-experiments.md
- .dsh/skills/book-blog-marketing/references/operating-workflow.md

Skill задаёт обязанности маркетингового сотрудника: исследование аудитории и конкурентов, стратегия, контент-календарь, подготовка оригинальных материалов, адаптация под Telegram/VK/YouTube/TikTok, SEO, аналитика и работа с черновиками.

## 2. Требования к обнаружению Skill

Согласно документации DeepSeek Harness, стандартный filesystem provider ищет проектные Skills в каталоге:

    <projectRoot>/.dsh/skills

Проектный корень определяется как ближайший родительский каталог с .git. Поэтому для автоматического обнаружения нужно открыть именно корень репозитория book-blog как рабочий проект в DSH. Если DSH запущен в другой папке, проектный Skill может не попасть в каталог.

В текущем профиле должны быть доступны соответствующие компоненты:
- @deepseek-ai/dsh-skill — реестр Skills;
- @deepseek-ai/dsh-skill-filesystem — обнаружение проектных и пользовательских файловых Skills;
- @deepseek-ai/dsh-tool-skill — предоставление модели каталога и загрузчика Skills.

Названия и состояние плагинов нужно проверить в установленной версии DSH. Наличие файлов в Git само по себе не доказывает, что Skill обнаружен или загружен.

## 3. Как проверить подключение

После открытия корня репозитория в DSH:
1. Проверь список обнаруженных Skills и найди book-blog-marketing.
2. Загрузи Skill и убедись, что доступны его инструкции и четыре справочных файла.
3. Попроси агента кратко описать позиционирование, аудитории и границы публикации.
4. Сверь ответ с файлами references и разделом 7 основного Skill.
5. Проверь, что агент не заявляет о доступе к аналитике или соцсетям, если соответствующие инструменты не подключены.

Если Skill отсутствует, проверь включение filesystem provider, model-facing skill tool и правильность корня проекта. Не создавай вторую копию Skill в пользовательском каталоге, пока не выяснена причина.

## 4. Безопасность credentials

Маршрутный токен SMM_DRAFT_TOKEN может храниться только в защищённом механизме credentials DSH и только после того, как владелец подтвердит готовность production-маршрута.

Агенту не нужны и не должны передаваться:
- SUPABASE_SMM_SECRET_KEY;
- SUPABASE_SMM_RUNNER_SECRET_KEY;
- Supabase service_role или другой привилегированный ключ БД;
- TELEGRAM_BOT_TOKEN;
- VK access token.

Не помещать значения секретов в .env, Git, Skill, Markdown, командную строку, логи или отчёты. Не просить DSH показать значение credential — проверять только наличие настроенного доступа и безопасный результат вызова.

## 5. Что доступно сейчас и что требует интеграций

Skill даёт рабочие инструкции, но не создаёт внешние права доступа.

| Возможность | Условие |
|---|---|
| Исследование открытых источников | В профиле DSH должен быть доступен web/search инструмент |
| Анализ файлов сайта и репозитория | DSH должен иметь workspace/filesystem доступ к репозиторию |
| Создание стратегии, календаря и текстов | Можно выполнять в текущей сессии без публикационных ключей |
| Изображения и видео | Требуется доступный инструмент генерации/редактирования или внешний разрешённый процесс |
| Аналитика сайта и соцсетей | Требуются реальные подключения Search Console, Яндекс Вебмастера, веб-аналитики и статистики площадок |
| Отправка черновиков в очередь сайта | Требуются production-маршрут, миграции/функции, конфигурация и только SMM_DRAFT_TOKEN |
| Одобрение и публикация | Только владелец через сайт и отдельный публикационный runner |

На дату этой спецификации SMM-интеграция проходит по отдельным открытым PR. Не считать незлитые изменения установленными в production. Пока интеграция не подтверждена, агент готовит черновики локально и передаёт их владельцу без заявления, что они попали в очередь.

## 6. Официальная документация DSH

Перед изменением конфигурации сверяй документацию версии, установленной у владельца. Текущие upstream-ориентиры:
- https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/skill/skill-filesystem/README.md
- https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/skills.md
- https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/architecture.md

Не меняй профиль, не устанавливай/не включай плагины и не меняй глобальные настройки DSH без отдельного разрешения владельца.

## 7. Многоагентный аудит и workflow

Для первого аудита добавлены:
- .dsh/skills/book-blog-marketing/references/first-run-audit.md — готовые инструкции
  и JS script для разделения исследования между четырьмя subagents;
- docs/smm/first-marketing-sprint.md — первый органический контентный пилот
  с датами, ссылками и неотправленными черновиками.

Аудит использует четыре независимых направления: продукт/путь читателя,
SEO/Search Console, русскоязычный рынок и редакционный каталог. Главный агент
объединяет результаты и проверяет противоречия. Все дочерние задачи read-only.

### Необязательные компоненты DSH Workflow

Для запуска приложенного workflow в профиле могут потребоваться следующие пакеты
(проверяй точные имена и совместимость со своей установленной версией DSH):

| Компонент | Назначение |
|---|---|
| @deepseek-ai/dsh-subagent | Общий сервис управления дочерними агентами |
| @deepseek-ai/dsh-subagent-spawn-in-process | Локальный in-process provider для subagents |
| @deepseek-ai/dsh-workflow | Workflow orchestration service |
| @deepseek-ai/dsh-workflow-ptc | Выполняет workflow script в Node PTC runtime |
| @deepseek-ai/dsh-tool-workflow | Показывает модели инструмент workflow |

Это не самодостаточный список зависимостей для произвольного профиля. Workflow PTC
также использует Node PTC runtime, sandbox и sandbox policy, filesystem/working
directory и другие сервисы композиции. Сверяй текущие upstream README перед изменением
профиля.

### Ограничения workflow

- Скрипт — обычное тело JavaScript с top-level await, завершающееся return значения.
  meta передаётся отдельно как JSON; не помещай export const meta внутрь script.
- parallel() подходит для четырёх независимых направлений аудита; agent() создаёт
  child-run. Результат обычного child failure может быть null, это нужно обработать.
- По умолчанию используй foreground. Не включай run_in_background для этого аудита.
- Workflow не является сохранённым расписанием и сам по себе не умеет продолжать
  прерванное исследование после перезапуска.
- Если workflow tool или subagent provider отсутствует, выполняй четыре направления
  последовательно. Не редактируй DSH profile автоматически.
- Не делегируй дочерним агентам credentials и не давай им write-задачи.

Официальные upstream-ориентиры:
- https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/subagent/subagent/README.md
- https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/workflow/tool-workflow/README.md
- https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/workflow/workflow-ptc/README.md

